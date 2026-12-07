import { describe, expect, test } from "bun:test";

import { type Document, UnknownIdError } from "@tablecore/engine";
import { fieldId, type FieldMetadata, tableId, type TableMetadata } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import {
  notesTable,
  sequentially,
  stamped,
  untyped,
  wellFormedText,
  withNotes,
} from "./support.ts";

const expectUnknownId = async (
  attempt: () => Promise<unknown>,
  kind: UnknownIdError["kind"],
  id: number,
) => {
  try {
    await attempt();
  } catch (error) {
    expect(error).toBeInstanceOf(UnknownIdError);
    expect(error).toMatchObject({ kind, id });
    return;
  }
  throw new Error(`expected an UnknownIdError for ${kind} ${id}`);
};

const describedNotes = async (doc: Document) => {
  const [notes] = (await doc.schema()).tables;
  if (notes === undefined) throw new Error("the notes Table is described");
  return notes;
};

const fieldNamed = (table: TableMetadata, name: string): FieldMetadata => {
  const field = table.fields.find((f) => f.name === name);
  if (field === undefined) throw new Error(`the ${name} Field is described`);
  return field;
};

describe("deleteField", () => {
  test("removes the Field from schema(), recordSchema() and reads", async () => {
    await withNotes(async (notes, doc) => {
      const { result } = await notes.apply({
        type: "createRecord",
        values: { title: "t", body: "b" },
      });
      const described = await describedNotes(doc);
      const body = fieldNamed(described, "body");

      await doc.apply({ type: "deleteField", fieldId: body.id });

      expect((await doc.schema()).tables).toEqual([
        { ...described, fields: described.fields.filter((f) => f.id !== body.id) },
      ]);
      expect((await notes.recordSchema()).keyof().options).toEqual<unknown>([
        "title",
        "id",
        "version",
        "created_at",
        "updated_at",
      ]);
      expect(await notes.read(result.recordId)).toEqual<unknown>({
        id: result.recordId,
        version: result.version,
        ...stamped,
        title: "t",
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("frees the Name at once; a re-created Field gets a new fieldId and no Values", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.option(wellFormedText), { maxLength: 5 }), async (bodies) => {
        await withNotes(async (notes, doc) => {
          const records = await sequentially(
            bodies,
            async (body) =>
              (await notes.apply({ type: "createRecord", values: { title: "t", body } })).result,
          );
          const described = await describedNotes(doc);
          const body = fieldNamed(described, "body");

          await doc.apply({ type: "deleteField", fieldId: body.id });
          const { result } = await doc.apply({
            type: "addField",
            tableId: described.id,
            name: "body",
            label: "Body again",
            fieldType: "text",
          });

          expect(result.fieldId).not.toBe(body.id);
          expect(fieldNamed(await describedNotes(doc), "body").id).toBe(result.fieldId);
          expect(await sequentially(records, ({ recordId }) => notes.read(recordId))).toEqual(
            records.map(({ recordId, version }) => ({
              id: recordId,
              version,
              ...stamped,
              title: "t",
              body: null,
            })),
          );
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("a write naming a deleted Field is rejected with a ZodError for the unknown key", async () => {
    await withNotes(async (notes, doc) => {
      const { result } = await notes.apply({
        type: "createRecord",
        values: { title: "t", body: "b" },
      });
      await doc.apply({
        type: "deleteField",
        fieldId: fieldNamed(await describedNotes(doc), "body").id,
      });
      const before = await notes.read(result.recordId);

      for (const op of [
        { type: "createRecord", values: { body: "x" } },
        {
          type: "updateRecord",
          recordId: result.recordId,
          expectedVersion: result.version,
          values: { body: "x" },
        },
      ]) {
        try {
          await untyped(notes).apply(op);
          throw new Error("expected a ZodError");
        } catch (error) {
          expect(error).toBeInstanceOf(ZodError);
          expect(error).toMatchObject({
            issues: [{ code: "unrecognized_keys", keys: ["body"], path: ["values"] }],
          });
        }
      }
      expect(await notes.read(result.recordId)).toEqual(before);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("writes after a deleteField never touch the deleted Column", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.record({ body: fc.option(fc.integer()), update: fc.boolean() }), {
          maxLength: 5,
        }),
        async (writes) => {
          await withNotes(async (notes, doc) => {
            const { result } = await notes.apply({ type: "createRecord", values: { body: "b" } });
            const described = await describedNotes(doc);
            await doc.apply({ type: "deleteField", fieldId: fieldNamed(described, "body").id });
            await doc.apply({
              type: "addField",
              tableId: described.id,
              name: "body",
              label: "Body",
              fieldType: "number",
            });
            const table = await doc.table(described.id);
            let version = result.version;

            for (const { body, update } of writes) {
              if (update) {
                version = (
                  await table.apply({
                    type: "updateRecord",
                    recordId: result.recordId,
                    expectedVersion: version,
                    values: { body },
                  })
                ).result.version;
              } else {
                await table.apply({ type: "createRecord", values: { body } });
              }
              expect(await doc.checkInvariants()).toEqual([]);
            }
          });
        },
      ),
    );
  });

  test("deleting a Table's last Field leaves Records with only their engine Columns", async () => {
    await withNotes(async (notes, doc) => {
      for (const field of (await describedNotes(doc)).fields) {
        await doc.apply({ type: "deleteField", fieldId: field.id });
      }
      const { result } = await notes.apply({ type: "createRecord", values: {} });

      expect((await describedNotes(doc)).fields).toEqual([]);
      expect(await notes.read(result.recordId)).toEqual<unknown>({
        id: result.recordId,
        version: result.version,
        ...stamped,
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("a deleted or unknown fieldId is rejected with an UnknownIdError of kind field", async () => {
    await withNotes(async (_, doc) => {
      const title = fieldNamed(await describedNotes(doc), "title");
      await doc.apply({ type: "deleteField", fieldId: title.id });
      const before = await doc.schema();

      for (const id of [title.id, fieldId.parse(999)]) {
        await expectUnknownId(() => doc.apply({ type: "deleteField", fieldId: id }), "field", id);
      }
      expect(await doc.schema()).toEqual(before);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("an invalid tableId or fieldId is rejected with a ZodError at its path", async () => {
    await withNotes(async (_, doc) => {
      const before = await doc.schema();
      for (const [type, key] of [
        ["deleteTable", "tableId"],
        ["deleteField", "fieldId"],
      ] as const) {
        for (const id of ["1", 0, 1.5, undefined]) {
          try {
            await untyped(doc).apply({ type, [key]: id });
            throw new Error("expected a ZodError");
          } catch (error) {
            expect(error).toBeInstanceOf(ZodError);
            expect(error).toMatchObject({ issues: [{ path: [key] }] });
          }
        }
      }
      expect(await doc.schema()).toEqual(before);
    });
  });
});

describe("deleteTable", () => {
  test("removes the Table from schema() and frees its Name at once for an empty Table", async () => {
    await withNotes(async (notes, doc) => {
      const { result } = await notes.apply({ type: "createRecord", values: { title: "t" } });
      const described = await describedNotes(doc);

      await doc.apply({ type: "deleteTable", tableId: described.id });
      expect((await doc.schema()).tables).toEqual([]);
      expect(await doc.checkInvariants()).toEqual([]);

      const created = (await doc.apply(notesTable)).result;
      expect(created.tableId).not.toBe(described.id);
      await expectUnknownId(
        async () => (await doc.table(created.tableId)).read(result.recordId),
        "record",
        result.recordId,
      );
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("a deleted Table is unknown to doc.table, open handles and every Operation", async () => {
    await withNotes(async (notes, doc) => {
      const { result } = await notes.apply({ type: "createRecord", values: { title: "t" } });
      const described = await describedNotes(doc);
      const title = fieldNamed(described, "title");
      await doc.apply({ type: "deleteTable", tableId: described.id });
      const before = await doc.schema();

      const attempts = [
        () => doc.table(described.id),
        () => notes.read(result.recordId),
        () => notes.recordSchema(),
        () => notes.apply({ type: "createRecord", values: { title: "u" } }),
        () =>
          notes.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: {},
          }),
        () => doc.apply({ type: "deleteTable", tableId: described.id }),
        () =>
          doc.apply({
            type: "addField",
            tableId: described.id,
            name: "due",
            label: "Due",
            fieldType: "date",
          }),
      ];
      for (const attempt of attempts) await expectUnknownId(attempt, "table", described.id);
      await expectUnknownId(
        () => doc.apply({ type: "deleteField", fieldId: title.id }),
        "field",
        title.id,
      );
      expect(await doc.schema()).toEqual(before);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("an unknown tableId is rejected with an UnknownIdError, and the Document is unchanged", async () => {
    await withNotes(async (_, doc) => {
      const before = await doc.schema();
      const id = tableId.parse(999);
      await expectUnknownId(() => doc.apply({ type: "deleteTable", tableId: id }), "table", id);
      expect(await doc.schema()).toEqual(before);
    });
  });
});
