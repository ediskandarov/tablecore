import { describe, expect, test } from "bun:test";

import { type Document, openDocument } from "@tablecore/engine";
import { fieldId, label, name, type RecordId, recordId, tableId } from "@tablecore/schema";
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

const step = fc.oneof(
  fc.record({ kind: fc.constant("createTable"), name: hostile, label: hostile, field: hostile }),
  fc.record({ kind: fc.constant("addField"), name: hostile, label: hostile }),
  fc.record(
    { kind: fc.constant("renameTable"), name: hostile, label: hostile },
    { requiredKeys: ["kind"] },
  ),
  fc.record(
    { kind: fc.constant("renameField"), name: hostile, label: hostile },
    { requiredKeys: ["kind"] },
  ),
  fc.record({ kind: fc.constant("createRecord"), value: hostile }),
  fc.record({ kind: fc.constant("updateRecord"), value: hostile }),
);

type Step = typeof step extends fc.Arbitrary<infer S> ? S : never;

const notes = tableId.parse(1);
const title = fieldId.parse(1);

const attempt = (work: () => unknown) => {
  try {
    return { result: work() };
  } catch (error) {
    return { error };
  }
};

const isName = (value: string) => name.safeParse(value).success;
const isLabel = (value: string) => label.safeParse(value).success;

const created = z.object({ result: z.object({ tableId, fieldIds: z.array(fieldId) }) });
const added = z.object({ result: z.object({ fieldId }) });
const createdRecord = z.object({ result: z.object({ recordId }) });

const withHostileInput = (run: (doc: Document, records: RecordId[]) => void) => {
  const doc = openDocument(":memory:");
  try {
    doc.apply(notesTable);
    run(doc, []);
  } finally {
    doc.close();
  }
};

const tableOf = (doc: Document, id: number) => doc.schema().tables.find((t) => t.id === id);

const titleName = (doc: Document) => tableOf(doc, notes)?.fields.find((f) => f.id === title)?.name;

const applyStep = (doc: Document, records: RecordId[], s: Step) => {
  const table = untyped(doc.table(notes));
  switch (s.kind) {
    case "createTable":
      return untyped(doc).apply({
        type: "createTable",
        name: s.name,
        label: s.label,
        fields: [{ name: s.field, label: s.label, fieldType: "text" }],
      });
    case "addField":
      return untyped(doc).apply({
        type: "addField",
        tableId: notes,
        name: s.name,
        label: s.label,
        fieldType: "text",
      });
    case "renameTable":
      return untyped(doc).apply({ ...s, type: "renameTable", tableId: notes });
    case "renameField":
      return untyped(doc).apply({ ...s, type: "renameField", fieldId: title });
    case "createRecord":
      return table.apply({
        type: "createRecord",
        values: { [titleName(doc) ?? "title"]: s.value },
      });
    case "updateRecord": {
      const [target] = records;
      if (target === undefined) return table.apply({ type: "createRecord", values: {} });
      return table.apply({
        type: "updateRecord",
        recordId: target,
        expectedVersion: doc.table(notes).read(target).version,
        values: { [titleName(doc) ?? "title"]: s.value },
      });
    }
  }
};

const mustBeRejected = (s: Step) => {
  switch (s.kind) {
    case "createTable":
      return !isName(s.name) || !isName(s.field) || !isLabel(s.label);
    case "addField":
      return !isName(s.name) || !isLabel(s.label);
    case "renameTable":
    case "renameField":
      return (
        (s.name !== undefined && !isName(s.name)) ||
        (s.label !== undefined && !isLabel(s.label)) ||
        (s.name === undefined && s.label === undefined)
      );
    case "createRecord":
    case "updateRecord":
      return false;
  }
};

const expectApplied = (doc: Document, records: RecordId[], s: Step, result: unknown) => {
  const valueOf = (id: RecordId) => {
    const read: Record<string, unknown> = doc.table(notes).read(id);
    return read[titleName(doc) ?? "title"];
  };
  switch (s.kind) {
    case "createTable": {
      const { tableId: id, fieldIds } = created.parse(result).result;
      expect(tableOf(doc, id)).toEqual<unknown>({
        id,
        name: s.name,
        label: s.label,
        fields: [{ id: fieldIds[0], name: s.field, label: s.label, fieldType: "text" }],
      });
      return;
    }
    case "addField": {
      const id = added.parse(result).result.fieldId;
      expect(tableOf(doc, notes)?.fields.find((f) => f.id === id)).toEqual<unknown>({
        id,
        name: s.name,
        label: s.label,
        fieldType: "text",
      });
      return;
    }
    case "renameTable": {
      const table = tableOf(doc, notes);
      if (s.name !== undefined) expect<string | undefined>(table?.name).toBe(s.name);
      if (s.label !== undefined) expect(table?.label).toBe(s.label);
      return;
    }
    case "renameField": {
      const field = tableOf(doc, notes)?.fields.find((f) => f.id === title);
      if (s.name !== undefined) expect<string | undefined>(field?.name).toBe(s.name);
      if (s.label !== undefined) expect(field?.label).toBe(s.label);
      return;
    }
    case "createRecord": {
      const id = createdRecord.parse(result).result.recordId;
      records.push(id);
      expect(valueOf(id)).toBe(s.value);
      return;
    }
    case "updateRecord": {
      const [target] = records;
      if (target === undefined) records.push(createdRecord.parse(result).result.recordId);
      else expect(valueOf(target)).toBe(s.value);
      return;
    }
  }
};

describe("hostile input", () => {
  test("never changes the structure of a statement: it is applied exactly or rejected by validation and changes nothing", () => {
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 12 }), (steps) => {
        withHostileInput((doc, records) => {
          for (const s of steps) {
            const snapshot = () => ({
              schema: doc.schema(),
              records: records.map((id) => doc.table(notes).read(id)),
            });
            const before = snapshot();
            const outcome = attempt(() => applyStep(doc, records, s));

            if ("error" in outcome) {
              expect(outcome.error).toBeInstanceOf(ZodError);
              expect(["createRecord", "updateRecord"]).not.toContain(s.kind);
              expect(snapshot()).toEqual(before);
            } else {
              expect(mustBeRejected(s)).toBe(false);
              expectApplied(doc, records, s, outcome.result);
            }
            expect(doc.checkInvariants()).toEqual([]);
          }
        });
      }),
    );
  });
});
