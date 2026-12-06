import { describe, expect, test } from "bun:test";

import { UnknownIdError } from "@tablecore/engine";
import { columnFieldType, tableId } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import { stamped, versionAt, wellFormedText, withNotes } from "./support.ts";

const valueOf = {
  text: wellFormedText,
  number: fc.integer(),
  checkbox: fc.boolean(),
  date: fc.constantFrom("2026-01-31", "0001-01-01", "9999-12-31"),
  url: fc.constantFrom("https://example.com", "http://localhost:3000/a?b=1"),
  email: fc.constantFrom("someone@example.com", "first.last@example.co.uk"),
} as const;

const addedValues = fc
  .constantFrom(...columnFieldType.options)
  .chain((type) => fc.tuple(fc.constant(type), valueOf[type], valueOf[type]));

describe("addField", () => {
  test("adds a Field that schema() lists after the Table's other Fields", () => {
    withNotes((_, doc) => {
      const [notes] = doc.schema().tables;
      if (notes === undefined) throw new Error("the notes Table is described");

      const { result } = doc.apply({
        type: "addField",
        tableId: notes.id,
        name: "due",
        label: "Due",
        fieldType: "date",
      });

      expect(doc.schema().tables).toEqual<unknown>([
        {
          ...notes,
          fields: [
            ...notes.fields,
            { id: result.fieldId, name: "due", label: "Due", fieldType: "date" },
          ],
        },
      ]);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("existing Records have no Value in an added Field, and keep their other Values", () => {
    fc.assert(
      fc.property(
        fc.array(fc.option(wellFormedText), { maxLength: 5 }),
        fc.constantFrom(...columnFieldType.options),
        (titles, type) => {
          withNotes((notes, doc) => {
            const records = titles.map((title) => {
              const { recordId, version } = notes.apply({
                type: "createRecord",
                values: { title },
              }).result;
              return { id: recordId, version, title };
            });
            const [described] = doc.schema().tables;
            if (described === undefined) throw new Error("the notes Table is described");

            doc.apply({
              type: "addField",
              tableId: described.id,
              name: "added",
              label: "Added",
              fieldType: type,
            });

            const table = doc.table(described.id);
            expect(records.map(({ id }) => table.read(id))).toEqual(
              records.map(({ id, version, title }) => ({
                id,
                version,
                ...stamped,
                title,
                body: null,
                added: null,
              })),
            );
            expect(doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("a Table handle opened before addField reads, writes and validates the new Field", () => {
    fc.assert(
      fc.property(addedValues, ([type, first, second]) => {
        withNotes((_, doc) => {
          const [described] = doc.schema().tables;
          if (described === undefined) throw new Error("the notes Table is described");
          const table = doc.table(described.id);
          const old = table.apply({ type: "createRecord", values: { title: "old" } });

          doc.apply({
            type: "addField",
            tableId: described.id,
            name: "added",
            label: "Added",
            fieldType: type,
          });
          const created = table.apply({ type: "createRecord", values: { added: first } });
          const updated = table.apply({
            type: "updateRecord",
            recordId: old.result.recordId,
            expectedVersion: old.result.version,
            values: { added: second },
          });

          expect(table.read(created.result.recordId)).toEqual({
            id: created.result.recordId,
            version: versionAt(created.seq),
            ...stamped,
            title: null,
            body: null,
            added: first,
          });
          expect(table.read(old.result.recordId)).toEqual({
            id: old.result.recordId,
            version: versionAt(updated.seq),
            ...stamped,
            title: "old",
            body: null,
            added: second,
          });
          expect(table.recordSchema().keyof().options).toEqual<unknown>([
            "title",
            "body",
            "added",
            "id",
            "version",
            "created_at",
            "updated_at",
          ]);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("an unknown tableId is rejected with an UnknownIdError, and the Document is unchanged", () => {
    withNotes((_, doc) => {
      const before = doc.schema();
      const attempt = () =>
        doc.apply({
          type: "addField",
          tableId: tableId.parse(999),
          name: "due",
          label: "Due",
          fieldType: "date",
        });

      expect(attempt).toThrow(UnknownIdError);
      expect(attempt).not.toThrow(ZodError);
      expect(doc.schema()).toEqual(before);
    });
  });
});
