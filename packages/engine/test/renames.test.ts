import { describe, expect, test } from "bun:test";

import { UnknownIdError } from "@tablecore/engine";
import { fieldId, tableId } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import { rejectionOf, sequentially, stamped, wellFormedText, withNotes } from "./support.ts";

describe("renameTable", () => {
  test("Values survive a Name rename, and a handle opened before it follows it", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.option(wellFormedText), { maxLength: 5 }), async (titles) => {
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

          await doc.apply({ type: "renameTable", tableId: described.id, name: "memos" });

          expect((await doc.schema()).tables).toEqual<unknown>([{ ...described, name: "memos" }]);
          expect(await sequentially(records, ({ id }) => notes.read(id))).toEqual(
            records.map(({ id, version, title }) => ({
              id,
              version,
              ...stamped,
              title,
              body: null,
            })),
          );
          const created = await notes.apply({ type: "createRecord", values: { body: "new" } });
          expect(await (await doc.table(described.id)).read(created.result.recordId)).toEqual({
            id: created.result.recordId,
            version: created.result.version,
            ...stamped,
            title: null,
            body: "new",
          });
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

describe("renameField", () => {
  test("Values survive a Name rename, and a handle opened before it follows it", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.option(wellFormedText), { maxLength: 5 }), async (titles) => {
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
          const title = described?.fields[0];
          if (described === undefined || title === undefined) {
            throw new Error("the notes Table and its title Field are described");
          }
          const table = await doc.table(described.id);

          await doc.apply({ type: "renameField", fieldId: title.id, name: "headline" });

          expect((await doc.schema()).tables).toEqual<unknown>([
            {
              ...described,
              fields: [{ ...title, name: "headline" }, ...described.fields.slice(1)],
            },
          ]);
          expect(await sequentially(records, ({ id }) => table.read(id))).toEqual<unknown>(
            records.map(({ id, version, title }) => ({
              id,
              version,
              ...stamped,
              headline: title,
              body: null,
            })),
          );
          const created = await table.apply({ type: "createRecord", values: { headline: "new" } });
          expect(await table.read(created.result.recordId)).toEqual({
            id: created.result.recordId,
            version: created.result.version,
            ...stamped,
            headline: "new",
            body: null,
          });
          expect((await table.recordSchema()).keyof().options).toEqual<unknown>([
            "headline",
            "body",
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
});

describe("renames of unknown ids", () => {
  test("an unknown tableId or fieldId is rejected with an UnknownIdError, and the Document is unchanged", async () => {
    await withNotes(async (_, doc) => {
      const before = await doc.schema();
      const attempts = [
        () => doc.apply({ type: "renameTable", tableId: tableId.parse(999), label: "X" }),
        () => doc.apply({ type: "renameField", fieldId: fieldId.parse(999), label: "X" }),
      ];

      for (const attempt of attempts) {
        const error = await rejectionOf(attempt);
        expect(error).toBeInstanceOf(UnknownIdError);
        expect(error).not.toBeInstanceOf(ZodError);
      }
      expect(await doc.schema()).toEqual(before);
    });
  });
});
