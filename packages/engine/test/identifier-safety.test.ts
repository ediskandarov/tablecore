import { describe, expect, test } from "bun:test";

import { type Document, openDocument } from "@tablecore/engine";
import {
  type FieldId,
  fieldId,
  label,
  name,
  type RecordId,
  recordId,
  type TableId,
  tableId,
} from "@tablecore/schema";
import fc from "fast-check";
import { z, ZodError } from "zod";

import { notesTable, untyped } from "./support.ts";

const fragment = fc.constantFrom(
  '"',
  "'",
  ";",
  "--",
  "/*",
  "*/",
  "(",
  ")",
  "\0",
  "?",
  "?1",
  "$1",
  ":x",
  "@x",
  " ",
  "x",
  "DROP TABLE notes",
  '"; DROP TABLE "_journal"; --',
  "') OR 1=1 --",
  "_tables",
  "sqlite_master",
);

const keyword = fc.constantFrom("select", "order", "group", "drop", "table", "where", "values");

const hostile = fc.oneof(
  fragment,
  keyword,
  fc
    .array(fc.oneof(fragment, keyword), { minLength: 2, maxLength: 6 })
    .map((parts) => parts.join("")),
);

const renaming = { name: hostile, label: hostile };

const step = fc.oneof(
  fc.record({ kind: fc.constant("createTable"), name: hostile, label: hostile, field: hostile }),
  fc.record({ kind: fc.constant("addField"), name: hostile, label: hostile }),
  fc.record({ kind: fc.constant("renameTable"), ...renaming }, { requiredKeys: ["kind"] }),
  fc.record({ kind: fc.constant("renameField"), ...renaming }, { requiredKeys: ["kind"] }),
  fc.record({ kind: fc.constant("createRecord"), value: hostile }),
  fc.record({ kind: fc.constant("updateRecord"), value: hostile }),
);

type Step = typeof step extends fc.Arbitrary<infer S> ? S : never;

type StepOf<K extends Step["kind"]> = Extract<Step, { kind: K }>;

const notes = tableId.parse(1);
const title = fieldId.parse(1);

const isName = (value: string) => name.safeParse(value).success;
const isLabel = (value: string) => label.safeParse(value).success;
const isRenaming = ({ name, label }: { name?: string; label?: string }) =>
  (name !== undefined || label !== undefined) &&
  (name === undefined || isName(name)) &&
  (label === undefined || isLabel(label));

const renamingOf = ({ kind: _, ...renaming }: StepOf<"renameTable" | "renameField">) => renaming;

const tableOf = async (doc: Document, id: TableId) =>
  (await doc.schema()).tables.find((t) => t.id === id);

const fieldOf = async (doc: Document, table: TableId, id: FieldId) =>
  (await tableOf(doc, table))?.fields.find((f) => f.id === id);

const titleName = async (doc: Document): Promise<string> =>
  (await fieldOf(doc, notes, title))?.name ?? "title";

const titleOf = async (doc: Document, id: RecordId) => {
  const read: Record<string, unknown> = await (await doc.table(notes)).read(id);
  return read[await titleName(doc)];
};

const created = z.object({ result: z.object({ tableId, fieldIds: z.array(fieldId) }) });
const added = z.object({ result: z.object({ fieldId }) });
const createdRecord = z.object({ result: z.object({ recordId }) });

type Kind<K extends Step["kind"]> = {
  apply: (doc: Document, target: RecordId, s: StepOf<K>) => Promise<unknown>;
  isValid: (s: StepOf<K>) => boolean;
  expectApplied: (
    doc: Document,
    target: RecordId,
    s: StepOf<K>,
    result: unknown,
  ) => Promise<void> | void;
};

const kinds: { [K in Step["kind"]]: Kind<K> } = {
  createTable: {
    apply: (doc, _, s) =>
      untyped(doc).apply({
        type: "createTable",
        name: s.name,
        label: s.label,
        fields: [{ name: s.field, label: s.label, fieldType: "text" }],
      }),
    isValid: (s) => isName(s.name) && isName(s.field) && isLabel(s.label),
    expectApplied: async (doc, _, s, result) => {
      const { tableId: id, fieldIds } = created.parse(result).result;
      expect(await tableOf(doc, id)).toEqual<unknown>({
        id,
        name: s.name,
        label: s.label,
        fields: [{ id: fieldIds[0], name: s.field, label: s.label, fieldType: "text" }],
      });
    },
  },
  addField: {
    apply: (doc, _, s) =>
      untyped(doc).apply({
        type: "addField",
        tableId: notes,
        name: s.name,
        label: s.label,
        fieldType: "text",
      }),
    isValid: (s) => isName(s.name) && isLabel(s.label),
    expectApplied: async (doc, _, s, result) => {
      const id = added.parse(result).result.fieldId;
      expect(await fieldOf(doc, notes, id)).toEqual<unknown>({
        id,
        name: s.name,
        label: s.label,
        fieldType: "text",
      });
    },
  },
  renameTable: {
    apply: (doc, _, s) =>
      untyped(doc).apply({ ...renamingOf(s), type: "renameTable", tableId: notes }),
    isValid: isRenaming,
    expectApplied: async (doc, _, s) => {
      const table = await tableOf(doc, notes);
      if (s.name !== undefined) expect<string | undefined>(table?.name).toBe(s.name);
      if (s.label !== undefined) expect(table?.label).toBe(s.label);
    },
  },
  renameField: {
    apply: (doc, _, s) =>
      untyped(doc).apply({ ...renamingOf(s), type: "renameField", fieldId: title }),
    isValid: isRenaming,
    expectApplied: async (doc, _, s) => {
      const field = await fieldOf(doc, notes, title);
      if (s.name !== undefined) expect<string | undefined>(field?.name).toBe(s.name);
      if (s.label !== undefined) expect(field?.label).toBe(s.label);
    },
  },
  createRecord: {
    apply: async (doc, _, s) =>
      untyped(await doc.table(notes)).apply({
        type: "createRecord",
        values: { [await titleName(doc)]: s.value },
      }),
    isValid: () => true,
    expectApplied: async (doc, _, s, result) => {
      expect(await titleOf(doc, createdRecord.parse(result).result.recordId)).toBe(s.value);
    },
  },
  updateRecord: {
    apply: async (doc, target, s) =>
      untyped(await doc.table(notes)).apply({
        type: "updateRecord",
        recordId: target,
        expectedVersion: (await (await doc.table(notes)).read(target)).version,
        values: { [await titleName(doc)]: s.value },
      }),
    isValid: () => true,
    expectApplied: async (doc, target, s) => {
      expect(await titleOf(doc, target)).toBe(s.value);
    },
  },
};

const kindOf = <K extends Step["kind"]>(s: StepOf<K>): Kind<K> => kinds[s.kind];

const isNameTaken = (error: unknown) =>
  error instanceof ZodError &&
  error.issues.every((issue) => issue.message.startsWith("This Name is already used"));

const withNotesDocument = async (
  run: (doc: Document, target: RecordId) => Promise<void> | void,
) => {
  const doc = await openDocument(":memory:");
  try {
    await doc.apply(notesTable);
    await run(
      doc,
      (await (await doc.table(notes)).apply({ type: "createRecord", values: {} })).result.recordId,
    );
  } finally {
    await doc.close();
  }
};

const attempt = async (work: () => Promise<unknown>) => {
  try {
    return { result: await work() };
  } catch (error) {
    return { error };
  }
};

describe("hostile input", () => {
  test("never changes the structure of a statement: valid input applies exactly, invalid input is rejected by validation and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 12 }), async (steps) => {
        await withNotesDocument(async (doc, target) => {
          for (const s of steps) {
            const kind = kindOf(s);
            const snapshot = async () => ({
              schema: await doc.schema(),
              record: await (await doc.table(notes)).read(target),
            });
            const before = await snapshot();
            const outcome = await attempt(() => kind.apply(doc, target, s));

            if ("error" in outcome) {
              expect(outcome.error).toBeInstanceOf(ZodError);
              if (kind.isValid(s)) expect(isNameTaken(outcome.error)).toBe(true);
              expect(await snapshot()).toEqual(before);
            } else {
              expect(kind.isValid(s)).toBe(true);
              await kind.expectApplied(doc, target, s, outcome.result);
            }
            expect(await doc.checkInvariants()).toEqual([]);
          }
        });
      }),
    );
  });
});
