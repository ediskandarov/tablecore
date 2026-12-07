import { describe, expect, test } from "bun:test";

import { openDocument } from "@tablecore/engine";
import type { CreateTableInput } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import {
  fieldNameTaken,
  nameTail,
  notesTable,
  rejectionOf,
  sequentially,
  tableNameTaken,
  takenOf,
  textWithLoneSurrogate,
  untyped,
  validName,
  withNotes,
} from "./support.ts";

const isControl = (text: string) => /\p{Cc}/u.test(text);
const isControlCode = (code: number) => code < 0x20 || (code >= 0x7f && code <= 0x9f);

const validLabel = fc.oneof(
  fc
    .string({ unit: "binary", minLength: 1, maxLength: 255 })
    .filter((text) => text.trim() !== "" && !isControl(text)),
  fc.constantFrom(" Notes ", "Cafe\u0301", "\u00a0x\u3000", "a\u200db", "\u{1f600}".repeat(255)),
);

const notString = fc.oneof(
  fc.constant(undefined),
  fc.anything().filter((value) => typeof value !== "string"),
);

const invalidName = fc.oneof(
  fc.constantFrom(
    "",
    "id",
    "version",
    "sqlite_",
    "_x",
    "1x",
    "Notes",
    "no-tes",
    "no tes",
    "é",
    "x".repeat(65),
  ),
  validName.map((name) => `sqlite_${name}`),
  fc.tuple(validName, fc.nat(), fc.constantFrom(...'AZ-. $é\u0000"')).map(([name, at, char]) => {
    const index = at % (name.length + 1);
    return name.slice(0, index) + char + name.slice(index);
  }),
  fc.tuple(validName, nameTail).map(([name, char]) => name + char.repeat(65 - name.length)),
  notString,
);

const invalidLabel = fc.oneof(
  fc.constantFrom(
    "",
    " ",
    "\t",
    "\u3000\u00a0",
    "a\u0000b",
    "a\nb",
    "\u007f",
    "\u0085",
    "\u{1f600}".repeat(256),
  ),
  fc.string({ unit: fc.constantFrom(" ", "\u00a0", "\u2028", "\u3000", "\ufeff") }),
  fc
    .tuple(validLabel, fc.nat(), fc.integer({ min: 0, max: 0x9f }).filter(isControlCode))
    .map(([label, at, code]) => {
      const index = at % (label.length + 1);
      return label.slice(0, index) + String.fromCharCode(code) + label.slice(index);
    }),
  fc
    .tuple(validLabel, fc.constantFrom("x", "\u{1f600}"))
    .map(([label, char]) => label + char.repeat(256 - [...label].length)),
  textWithLoneSurrogate.filter((text) => text.trim() !== ""),
  notString,
);

const field = (name: string, label: string) => ({ name, label, fieldType: "text" as const });

const issuePaths = async (attempt: () => Promise<unknown>) => {
  try {
    await attempt();
  } catch (error) {
    if (error instanceof ZodError) {
      const paths = error.issues.map(({ path }) => [JSON.stringify(path), path] as const);
      return [...new Map(paths).values()];
    }
    throw error;
  }
  throw new Error("expected a ZodError");
};

describe("Names and Labels", () => {
  test("valid Names and Labels round-trip through schema() exactly", async () => {
    await fc.assert(
      fc.asyncProperty(
        validName,
        validLabel,
        fc.uniqueArray(fc.tuple(validName, validLabel), { selector: ([name]) => name }),
        async (name, label, fields) => {
          const doc = await openDocument(":memory:");
          try {
            const op = {
              type: "createTable",
              name,
              label,
              fields: fields.map(([n, l]) => field(n, l)),
            } satisfies CreateTableInput;
            const { result } = await doc.apply(op);

            const { tables } = await doc.schema();

            expect(tables.map(({ id, name, label }) => ({ id, name, label }))).toEqual<unknown>([
              { id: result.tableId, name, label },
            ]);
            expect(tables.flatMap(({ fields }) => fields.map(({ id }) => id))).toEqual(
              result.fieldIds,
            );
            expect(
              tables.flatMap(({ fields }) =>
                fields.map(({ name, label, fieldType }) => ({ name, label, fieldType })),
              ),
            ).toEqual<unknown>(op.fields);
            expect(await doc.checkInvariants()).toEqual([]);
          } finally {
            await doc.close();
          }
        },
      ),
    );
  });

  test("an invalid Name or Label is rejected naming its path, and the Document is unchanged", async () => {
    const positions = fc.constantFrom(
      { path: ["name"], invalid: invalidName },
      { path: ["label"], invalid: invalidLabel },
      { path: ["fields", 1, "name"], invalid: invalidName },
      { path: ["fields", 1, "label"], invalid: invalidLabel },
    );
    await fc.assert(
      fc.asyncProperty(
        positions.chain(({ path, invalid }) => fc.tuple(fc.constant(path), invalid)),
        async ([path, bad]) => {
          const doc = await openDocument(":memory:");
          try {
            await doc.apply(notesTable);
            const before = await doc.schema();
            const op = {
              type: "createTable",
              name: "other",
              label: "Other",
              fields: [field("a", "A"), field("b", "B")],
            };
            const [key, index, fieldKey] = path;
            const attempt =
              fieldKey === undefined
                ? { ...op, [String(key)]: bad }
                : {
                    ...op,
                    fields: op.fields.map((f, i) => (i === index ? { ...f, [fieldKey]: bad } : f)),
                  };

            expect(await issuePaths(() => untyped(doc).apply(attempt))).toEqual([[...path]]);
            expect(await doc.schema()).toEqual(before);
            expect(await doc.checkInvariants()).toEqual([]);
          } finally {
            await doc.close();
          }
        },
      ),
    );
  });

  test("a Name already used by another Table is refused with a NameTakenError, and the Document is unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(validName, { minLength: 1, maxLength: 5 }),
        fc.nat(),
        validLabel,
        async (names, pick, label) => {
          const doc = await openDocument(":memory:");
          try {
            for (const name of names)
              await doc.apply({ type: "createTable", name, label, fields: [] });
            const before = await doc.schema();
            const taken = names[pick % names.length];
            if (taken === undefined) throw new Error("names is never empty");

            expect(
              takenOf(
                await rejectionOf(() =>
                  doc.apply({ type: "createTable", name: taken, label: "Again", fields: [] }),
                ),
              ),
            ).toEqual(tableNameTaken(taken));
            expect(await doc.schema()).toEqual(before);
            expect(await doc.checkInvariants()).toEqual([]);
          } finally {
            await doc.close();
          }
        },
      ),
    );
  });

  test("a Field Name repeated within one createTable is rejected at the repeat", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(validName, { minLength: 1, maxLength: 8 }),
        fc.nat(),
        fc.nat(),
        async (names, from, to) => {
          const doc = await openDocument(":memory:");
          try {
            await doc.apply(notesTable);
            const before = await doc.schema();
            const at = to % (names.length + 1);
            const repeated = names[from % names.length] ?? "";
            const fieldNames = names.toSpliced(at, 0, repeated);
            const repeatAt = fieldNames.indexOf(repeated, fieldNames.indexOf(repeated) + 1);

            expect(
              await issuePaths(() =>
                doc.apply({
                  type: "createTable",
                  name: "other",
                  label: "Other",
                  fields: fieldNames.map((name) => field(name, "Same")),
                }),
              ),
            ).toEqual([["fields", repeatAt, "name"]]);
            expect(await doc.schema()).toEqual(before);
            expect(await doc.checkInvariants()).toEqual([]);
          } finally {
            await doc.close();
          }
        },
      ),
    );
  });

  test("Labels need not be unique, and Tables may share Field Names", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(validName, { minLength: 2, maxLength: 5 }),
        validLabel,
        validName,
        async (names, label, fieldName) => {
          const doc = await openDocument(":memory:");
          try {
            for (const name of names) {
              await doc.apply({
                type: "createTable",
                name,
                label,
                fields: [field(fieldName, label)],
              });
            }

            expect(
              (await doc.schema()).tables.map((table) => ({
                name: table.name,
                label: table.label,
                fields: table.fields.map((f) => [f.name, f.label]),
              })),
            ).toEqual<unknown>(
              names.map((name) => ({ name, label, fields: [[fieldName, label]] })),
            );
            expect(await doc.checkInvariants()).toEqual([]);
          } finally {
            await doc.close();
          }
        },
      ),
    );
  });

  test("addField accepts every valid Name and Label and schema() lists them exactly", async () => {
    await fc.assert(
      fc.asyncProperty(validName, validLabel, async (name, label) => {
        await withNotes(async (_, doc) => {
          const notes = (await doc.schema()).tables[0];
          if (notes === undefined) throw new Error("the notes Table is described");

          const { result } = await doc.apply({
            type: "addField",
            tableId: notes.id,
            name,
            label,
            fieldType: "text",
          });

          expect((await doc.schema()).tables[0]?.fields.at(-1)).toEqual<unknown>({
            id: result.fieldId,
            name,
            label,
            fieldType: "text",
          });
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("addField rejects an invalid Name or Label naming its path, and the Document is unchanged", async () => {
    const positions = fc.constantFrom(
      { key: "name", invalid: invalidName },
      { key: "label", invalid: invalidLabel },
    );
    await fc.assert(
      fc.asyncProperty(
        positions.chain(({ key, invalid }) => fc.tuple(fc.constant(key), invalid)),
        async ([key, bad]) => {
          await withNotes(async (_, doc) => {
            const before = await doc.schema();
            const op = {
              type: "addField",
              tableId: before.tables[0]?.id,
              name: "due",
              label: "Due",
              fieldType: "date",
            };

            expect(await issuePaths(() => untyped(doc).apply({ ...op, [key]: bad }))).toEqual([
              [key],
            ]);
            expect(await doc.schema()).toEqual(before);
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("addField refuses a Name used by another Field of the Table with a NameTakenError, not one of another Table", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(validName, { minLength: 1, maxLength: 5 }),
        fc.nat(),
        async (names, pick) => {
          const doc = await openDocument(":memory:");
          try {
            const fields = names.map((name) => field(name, "Same"));
            const { result: mine } = await doc.apply({
              type: "createTable",
              name: "a",
              label: "A",
              fields,
            });
            const { result: other } = await doc.apply({
              type: "createTable",
              name: "b",
              label: "B",
              fields: [],
            });
            const taken = names[pick % names.length];
            if (taken === undefined) throw new Error("names is never empty");
            const before = await doc.schema();
            const op = {
              type: "addField",
              name: taken,
              label: "Again",
              fieldType: "text",
            } as const;

            expect(
              takenOf(await rejectionOf(() => doc.apply({ ...op, tableId: mine.tableId }))),
            ).toEqual(fieldNameTaken(mine.tableId, taken));
            expect(await doc.schema()).toEqual(before);

            await doc.apply({ ...op, tableId: other.tableId });

            expect((await doc.schema()).tables[1]?.fields.map(({ name }) => name)).toEqual<unknown>(
              [taken],
            );
            expect(await doc.checkInvariants()).toEqual([]);
          } finally {
            await doc.close();
          }
        },
      ),
    );
  });

  test("renameTable needs a name or a label, and the Document is unchanged", async () => {
    await withNotes(async (_, doc) => {
      const before = await doc.schema();
      const tableId = before.tables[0]?.id;

      expect(await issuePaths(() => untyped(doc).apply({ type: "renameTable", tableId }))).toEqual([
        [],
      ]);
      expect(await doc.schema()).toEqual(before);
    });
  });

  test("renameTable accepts every valid Name and Label and schema() lists them exactly", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(validName), fc.option(validLabel), async (name, label) => {
        fc.pre(name !== null || label !== null);
        await withNotes(async (_, doc) => {
          const [notes] = (await doc.schema()).tables;
          if (notes === undefined) throw new Error("the notes Table is described");

          await doc.apply({
            type: "renameTable",
            tableId: notes.id,
            ...(name === null ? {} : { name }),
            ...(label === null ? {} : { label }),
          });

          expect((await doc.schema()).tables).toEqual<unknown>([
            { ...notes, name: name ?? notes.name, label: label ?? notes.label },
          ]);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("renameTable rejects an invalid Name or Label naming its path, and the Document is unchanged", async () => {
    const present = (value: unknown) => value !== undefined;
    const positions = fc.constantFrom(
      { key: "name", invalid: invalidName.filter(present) },
      { key: "label", invalid: invalidLabel.filter(present) },
    );
    await fc.assert(
      fc.asyncProperty(
        positions.chain(({ key, invalid }) => fc.tuple(fc.constant(key), invalid)),
        async ([key, bad]) => {
          await withNotes(async (_, doc) => {
            const before = await doc.schema();
            const op = { type: "renameTable", tableId: before.tables[0]?.id };

            expect(await issuePaths(() => untyped(doc).apply({ ...op, [key]: bad }))).toEqual([
              [key],
            ]);
            expect(await doc.schema()).toEqual(before);
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("renameTable refuses a Name used by another Table with a NameTakenError and accepts its own", async () => {
    await fc.assert(
      fc.asyncProperty(fc.uniqueArray(validName, { minLength: 2, maxLength: 4 }), async (names) => {
        const doc = await openDocument(":memory:");
        try {
          const ids = await sequentially(
            names,
            async (name) =>
              (await doc.apply({ type: "createTable", name, label: "Same", fields: [] })).result
                .tableId,
          );
          const [first, second] = ids;
          const [own, taken] = names;
          if (first === undefined || second === undefined) throw new Error("two Tables exist");
          if (own === undefined || taken === undefined) throw new Error("two Names exist");
          const before = await doc.schema();

          expect(
            takenOf(
              await rejectionOf(() =>
                doc.apply({ type: "renameTable", tableId: first, name: taken }),
              ),
            ),
          ).toEqual(tableNameTaken(taken));
          expect(await doc.schema()).toEqual(before);

          await doc.apply({ type: "renameTable", tableId: first, name: own, label: "Own" });

          expect((await doc.schema()).tables[0]).toEqual<unknown>({
            id: first,
            name: own,
            label: "Own",
            fields: [],
          });
          expect(await doc.checkInvariants()).toEqual([]);
        } finally {
          await doc.close();
        }
      }),
    );
  });

  test("renameField needs a name or a label, and the Document is unchanged", async () => {
    await withNotes(async (_, doc) => {
      const before = await doc.schema();
      const fieldId = before.tables[0]?.fields[0]?.id;

      expect(await issuePaths(() => untyped(doc).apply({ type: "renameField", fieldId }))).toEqual([
        [],
      ]);
      expect(await doc.schema()).toEqual(before);
    });
  });

  test("renameField accepts every valid Name and Label and schema() lists them exactly", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(validName), fc.option(validLabel), async (name, label) => {
        fc.pre((name !== null || label !== null) && name !== "body");
        await withNotes(async (_, doc) => {
          const [notes] = (await doc.schema()).tables;
          const [title, ...others] = notes?.fields ?? [];
          if (notes === undefined || title === undefined) {
            throw new Error("the notes Table and its title Field are described");
          }

          await doc.apply({
            type: "renameField",
            fieldId: title.id,
            ...(name === null ? {} : { name }),
            ...(label === null ? {} : { label }),
          });

          expect((await doc.schema()).tables[0]?.fields).toEqual<unknown>([
            { ...title, name: name ?? title.name, label: label ?? title.label },
            ...others,
          ]);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("renameField rejects an invalid Name or Label naming its path, and the Document is unchanged", async () => {
    const present = (value: unknown) => value !== undefined;
    const positions = fc.constantFrom(
      { key: "name", invalid: invalidName.filter(present) },
      { key: "label", invalid: invalidLabel.filter(present) },
    );
    await fc.assert(
      fc.asyncProperty(
        positions.chain(({ key, invalid }) => fc.tuple(fc.constant(key), invalid)),
        async ([key, bad]) => {
          await withNotes(async (_, doc) => {
            const before = await doc.schema();
            const op = { type: "renameField", fieldId: before.tables[0]?.fields[0]?.id };

            expect(await issuePaths(() => untyped(doc).apply({ ...op, [key]: bad }))).toEqual([
              [key],
            ]);
            expect(await doc.schema()).toEqual(before);
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("renameField refuses a Name used by another Field of the Table with a NameTakenError, not one of another Table, and accepts its own", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(validName, { minLength: 2, maxLength: 5 }),
        fc.nat(),
        async (names, pick) => {
          const doc = await openDocument(":memory:");
          try {
            const fields = names.map((name) => field(name, "Same"));
            const { result: mine } = await doc.apply({
              type: "createTable",
              name: "a",
              label: "A",
              fields,
            });
            const { result: other } = await doc.apply({
              type: "createTable",
              name: "b",
              label: "B",
              fields: [field("x", "X")],
            });
            const [renamed, ...rest] = mine.fieldIds;
            const [own, ...others] = names;
            const taken = others[pick % others.length];
            const [foreign] = other.fieldIds;
            if (renamed === undefined || foreign === undefined) throw new Error("Fields exist");
            if (own === undefined || taken === undefined) throw new Error("two Names exist");
            const before = await doc.schema();

            expect(
              takenOf(
                await rejectionOf(() =>
                  doc.apply({ type: "renameField", fieldId: renamed, name: taken }),
                ),
              ),
            ).toEqual(fieldNameTaken(mine.tableId, taken));
            expect(await doc.schema()).toEqual(before);

            await doc.apply({ type: "renameField", fieldId: renamed, name: own, label: "Own" });
            await doc.apply({ type: "renameField", fieldId: foreign, name: taken });

            expect((await doc.schema()).tables.map(({ fields }) => fields)).toEqual<unknown>([
              [
                { id: renamed, name: own, label: "Own", fieldType: "text" },
                ...rest.map((id, i) => ({ id, name: others[i], label: "Same", fieldType: "text" })),
              ],
              [{ id: foreign, name: taken, label: "X", fieldType: "text" }],
            ]);
            expect(await doc.checkInvariants()).toEqual([]);
          } finally {
            await doc.close();
          }
        },
      ),
    );
  });
});
