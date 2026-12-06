import { describe, expect, test } from "bun:test";

import { type Document, UnknownIdError } from "@tablecore/engine";
import { fieldId, type FieldMetadata, tableId, type TableMetadata } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import { notesTable, stamped, untyped, wellFormedText, withNotes } from "./support.ts";

const expectUnknownId = (attempt: () => unknown, kind: UnknownIdError["kind"], id: number) => {
  try {
    attempt();
  } catch (error) {
    expect(error).toBeInstanceOf(UnknownIdError);
    expect(error).toMatchObject({ kind, id });
    return;
  }
  throw new Error(`expected an UnknownIdError for ${kind} ${id}`);
};

const describedNotes = (doc: Document) => {
  const [notes] = doc.schema().tables;
  if (notes === undefined) throw new Error("the notes Table is described");
  return notes;
};

const fieldNamed = (table: TableMetadata, name: string): FieldMetadata => {
  const field = table.fields.find((f) => f.name === name);
  if (field === undefined) throw new Error(`the ${name} Field is described`);
  return field;
};

describe("deleteField", () => {
  test("removes the Field from schema(), recordSchema() and reads", () => {
    withNotes((notes, doc) => {
      const { result } = notes.apply({ type: "createRecord", values: { title: "t", body: "b" } });
      const described = describedNotes(doc);
      const body = fieldNamed(described, "body");

      doc.apply({ type: "deleteField", fieldId: body.id });

      expect(doc.schema().tables).toEqual([
        { ...described, fields: described.fields.filter((f) => f.id !== body.id) },
      ]);
      expect(notes.recordSchema().keyof().options).toEqual<unknown>([
        "title",
        "id",
        "version",
        "created_at",
        "updated_at",
      ]);
      expect(notes.read(result.recordId)).toEqual<unknown>({
        id: result.recordId,
        version: result.version,
        ...stamped,
        title: "t",
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("frees the Name at once; a re-created Field gets a new fieldId and no Values", () => {
    fc.assert(
      fc.property(fc.array(fc.option(wellFormedText), { maxLength: 5 }), (bodies) => {
        withNotes((notes, doc) => {
          const records = bodies.map(
            (body) => notes.apply({ type: "createRecord", values: { title: "t", body } }).result,
          );
          const described = describedNotes(doc);
          const body = fieldNamed(described, "body");

          doc.apply({ type: "deleteField", fieldId: body.id });
          const { result } = doc.apply({
            type: "addField",
            tableId: described.id,
            name: "body",
            label: "Body again",
            fieldType: "text",
          });

          expect(result.fieldId).not.toBe(body.id);
          expect(fieldNamed(describedNotes(doc), "body").id).toBe(result.fieldId);
          expect(records.map(({ recordId }) => notes.read(recordId))).toEqual(
            records.map(({ recordId, version }) => ({
              id: recordId,
              version,
              ...stamped,
              title: "t",
              body: null,
            })),
          );
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("a write naming a deleted Field is rejected with a ZodError for the unknown key", () => {
    withNotes((notes, doc) => {
      const { result } = notes.apply({ type: "createRecord", values: { title: "t", body: "b" } });
      doc.apply({ type: "deleteField", fieldId: fieldNamed(describedNotes(doc), "body").id });
      const before = notes.read(result.recordId);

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
          untyped(notes).apply(op);
          throw new Error("expected a ZodError");
        } catch (error) {
          expect(error).toBeInstanceOf(ZodError);
          expect(error).toMatchObject({
            issues: [{ code: "unrecognized_keys", keys: ["body"], path: ["values"] }],
          });
        }
      }
      expect(notes.read(result.recordId)).toEqual(before);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("writes after a deleteField never touch the deleted Column", () => {
    fc.assert(
      fc.property(
        fc.array(fc.record({ body: fc.option(fc.integer()), update: fc.boolean() }), {
          maxLength: 5,
        }),
        (writes) => {
          withNotes((notes, doc) => {
            const { result } = notes.apply({ type: "createRecord", values: { body: "b" } });
            const described = describedNotes(doc);
            doc.apply({ type: "deleteField", fieldId: fieldNamed(described, "body").id });
            doc.apply({
              type: "addField",
              tableId: described.id,
              name: "body",
              label: "Body",
              fieldType: "number",
            });
            const table = doc.table(described.id);
            let version = result.version;

            for (const { body, update } of writes) {
              if (update) {
                version = table.apply({
                  type: "updateRecord",
                  recordId: result.recordId,
                  expectedVersion: version,
                  values: { body },
                }).result.version;
              } else {
                table.apply({ type: "createRecord", values: { body } });
              }
              expect(doc.checkInvariants()).toEqual([]);
            }
          });
        },
      ),
    );
  });

  test("deleting a Table's last Field leaves Records with only their engine Columns", () => {
    withNotes((notes, doc) => {
      for (const field of describedNotes(doc).fields) {
        doc.apply({ type: "deleteField", fieldId: field.id });
      }
      const { result } = notes.apply({ type: "createRecord", values: {} });

      expect(describedNotes(doc).fields).toEqual([]);
      expect(notes.read(result.recordId)).toEqual<unknown>({
        id: result.recordId,
        version: result.version,
        ...stamped,
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("a deleted or unknown fieldId is rejected with an UnknownIdError of kind field", () => {
    withNotes((_, doc) => {
      const title = fieldNamed(describedNotes(doc), "title");
      doc.apply({ type: "deleteField", fieldId: title.id });
      const before = doc.schema();

      for (const id of [title.id, fieldId.parse(999)]) {
        expectUnknownId(() => doc.apply({ type: "deleteField", fieldId: id }), "field", id);
      }
      expect(doc.schema()).toEqual(before);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("an invalid tableId or fieldId is rejected with a ZodError at its path", () => {
    withNotes((_, doc) => {
      const before = doc.schema();
      for (const [type, key] of [
        ["deleteTable", "tableId"],
        ["deleteField", "fieldId"],
      ] as const) {
        for (const id of ["1", 0, 1.5, undefined]) {
          try {
            untyped(doc).apply({ type, [key]: id });
            throw new Error("expected a ZodError");
          } catch (error) {
            expect(error).toBeInstanceOf(ZodError);
            expect(error).toMatchObject({ issues: [{ path: [key] }] });
          }
        }
      }
      expect(doc.schema()).toEqual(before);
    });
  });
});

describe("deleteTable", () => {
  test("removes the Table from schema() and frees its Name at once for an empty Table", () => {
    withNotes((notes, doc) => {
      const { result } = notes.apply({ type: "createRecord", values: { title: "t" } });
      const described = describedNotes(doc);

      doc.apply({ type: "deleteTable", tableId: described.id });
      expect(doc.schema().tables).toEqual([]);
      expect(doc.checkInvariants()).toEqual([]);

      const created = doc.apply(notesTable).result;
      expect(created.tableId).not.toBe(described.id);
      expectUnknownId(
        () => doc.table(created.tableId).read(result.recordId),
        "record",
        result.recordId,
      );
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("a deleted Table is unknown to doc.table, open handles and every Operation", () => {
    withNotes((notes, doc) => {
      const { result } = notes.apply({ type: "createRecord", values: { title: "t" } });
      const described = describedNotes(doc);
      const title = fieldNamed(described, "title");
      doc.apply({ type: "deleteTable", tableId: described.id });
      const before = doc.schema();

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
      for (const attempt of attempts) expectUnknownId(attempt, "table", described.id);
      expectUnknownId(
        () => doc.apply({ type: "deleteField", fieldId: title.id }),
        "field",
        title.id,
      );
      expect(doc.schema()).toEqual(before);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("an unknown tableId is rejected with an UnknownIdError, and the Document is unchanged", () => {
    withNotes((_, doc) => {
      const before = doc.schema();
      const id = tableId.parse(999);
      expectUnknownId(() => doc.apply({ type: "deleteTable", tableId: id }), "table", id);
      expect(doc.schema()).toEqual(before);
    });
  });
});
