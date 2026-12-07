import { describe, expect, test } from "bun:test";

import { UnknownIdError } from "@tablecore/engine";
import { columnFieldType, tableId } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import {
  rejectionOf,
  sequentially,
  stamped,
  versionAt,
  wellFormedText,
  withNotes,
} from "./support.ts";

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
  test("adds a Field that schema() lists after the Table's other Fields", async () => {
    await withNotes(async (_, doc) => {
      const [notes] = (await doc.schema()).tables;
      if (notes === undefined) throw new Error("the notes Table is described");

      const { result } = await doc.apply({
        type: "addField",
        tableId: notes.id,
        name: "due",
        label: "Due",
        fieldType: "date",
      });

      expect((await doc.schema()).tables).toEqual<unknown>([
        {
          ...notes,
          fields: [
            ...notes.fields,
            { id: result.fieldId, name: "due", label: "Due", fieldType: "date" },
          ],
        },
      ]);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("existing Records have no Value in an added Field, and keep their other Values", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.option(wellFormedText), { maxLength: 5 }),
        fc.constantFrom(...columnFieldType.options),
        async (titles, type) => {
          await withNotes(async (notes, doc) => {
            const records = await sequentially(titles, async (title) => {
              const { recordId, version } = (
                await notes.apply({
                  type: "createRecord",
                  values: { title },
                })
              ).result;
              return { id: recordId, version, title };
            });
            const [described] = (await doc.schema()).tables;
            if (described === undefined) throw new Error("the notes Table is described");

            await doc.apply({
              type: "addField",
              tableId: described.id,
              name: "added",
              label: "Added",
              fieldType: type,
            });

            const table = await doc.table(described.id);
            expect(await sequentially(records, ({ id }) => table.read(id))).toEqual(
              records.map(({ id, version, title }) => ({
                id,
                version,
                ...stamped,
                title,
                body: null,
                added: null,
              })),
            );
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("a Table handle opened before addField reads, writes and validates the new Field", async () => {
    await fc.assert(
      fc.asyncProperty(addedValues, async ([type, first, second]) => {
        await withNotes(async (_, doc) => {
          const [described] = (await doc.schema()).tables;
          if (described === undefined) throw new Error("the notes Table is described");
          const table = await doc.table(described.id);
          const old = await table.apply({ type: "createRecord", values: { title: "old" } });

          await doc.apply({
            type: "addField",
            tableId: described.id,
            name: "added",
            label: "Added",
            fieldType: type,
          });
          const created = await table.apply({ type: "createRecord", values: { added: first } });
          const updated = await table.apply({
            type: "updateRecord",
            recordId: old.result.recordId,
            expectedVersion: old.result.version,
            values: { added: second },
          });

          expect(await table.read(created.result.recordId)).toEqual({
            id: created.result.recordId,
            version: versionAt(created.seq),
            ...stamped,
            title: null,
            body: null,
            added: first,
          });
          expect(await table.read(old.result.recordId)).toEqual({
            id: old.result.recordId,
            version: versionAt(updated.seq),
            ...stamped,
            title: "old",
            body: null,
            added: second,
          });
          expect((await table.recordSchema()).keyof().options).toEqual<unknown>([
            "title",
            "body",
            "added",
            "id",
            "version",
            "created_at",
            "updated_at",
          ]);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("an unknown tableId is rejected with an UnknownIdError, and the Document is unchanged", async () => {
    await withNotes(async (_, doc) => {
      const before = await doc.schema();
      const attempt = () =>
        doc.apply({
          type: "addField",
          tableId: tableId.parse(999),
          name: "due",
          label: "Due",
          fieldType: "date",
        });

      const error = await rejectionOf(attempt);
      expect(error).toBeInstanceOf(UnknownIdError);
      expect(error).not.toBeInstanceOf(ZodError);
      expect(await doc.schema()).toEqual(before);
    });
  });
});
