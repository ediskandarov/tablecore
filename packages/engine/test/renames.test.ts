import { describe, expect, test } from "bun:test";

import { UnknownIdError } from "@tablecore/engine";
import { fieldId, tableId } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import { stamped, wellFormedText, withNotes } from "./support.ts";

describe("renameTable", () => {
  test("Values survive a Name rename, and a handle opened before it follows it", () => {
    fc.assert(
      fc.property(fc.array(fc.option(wellFormedText), { maxLength: 5 }), (titles) => {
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

          doc.apply({ type: "renameTable", tableId: described.id, name: "memos" });

          expect(doc.schema().tables).toEqual<unknown>([{ ...described, name: "memos" }]);
          expect(records.map(({ id }) => notes.read(id))).toEqual(
            records.map(({ id, version, title }) => ({
              id,
              version,
              ...stamped,
              title,
              body: null,
            })),
          );
          const created = notes.apply({ type: "createRecord", values: { body: "new" } });
          expect(doc.table(described.id).read(created.result.recordId)).toEqual({
            id: created.result.recordId,
            version: created.result.version,
            ...stamped,
            title: null,
            body: "new",
          });
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

describe("renameField", () => {
  test("Values survive a Name rename, and a handle opened before it follows it", () => {
    fc.assert(
      fc.property(fc.array(fc.option(wellFormedText), { maxLength: 5 }), (titles) => {
        withNotes((notes, doc) => {
          const records = titles.map((title) => {
            const { recordId, version } = notes.apply({
              type: "createRecord",
              values: { title },
            }).result;
            return { id: recordId, version, title };
          });
          const [described] = doc.schema().tables;
          const title = described?.fields[0];
          if (described === undefined || title === undefined) {
            throw new Error("the notes Table and its title Field are described");
          }
          const table = doc.table(described.id);

          doc.apply({ type: "renameField", fieldId: title.id, name: "headline" });

          expect(doc.schema().tables).toEqual<unknown>([
            {
              ...described,
              fields: [{ ...title, name: "headline" }, ...described.fields.slice(1)],
            },
          ]);
          expect(records.map(({ id }) => table.read(id))).toEqual<unknown>(
            records.map(({ id, version, title }) => ({
              id,
              version,
              ...stamped,
              headline: title,
              body: null,
            })),
          );
          const created = table.apply({ type: "createRecord", values: { headline: "new" } });
          expect(table.read(created.result.recordId)).toEqual({
            id: created.result.recordId,
            version: created.result.version,
            ...stamped,
            headline: "new",
            body: null,
          });
          expect(table.recordSchema().keyof().options).toEqual<unknown>([
            "headline",
            "body",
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
});

describe("renames of unknown ids", () => {
  test("an unknown tableId or fieldId is rejected with an UnknownIdError, and the Document is unchanged", () => {
    withNotes((_, doc) => {
      const before = doc.schema();
      const attempts = [
        () => doc.apply({ type: "renameTable", tableId: tableId.parse(999), label: "X" }),
        () => doc.apply({ type: "renameField", fieldId: fieldId.parse(999), label: "X" }),
      ];

      for (const attempt of attempts) {
        expect(attempt).toThrow(UnknownIdError);
        expect(attempt).not.toThrow(ZodError);
      }
      expect(doc.schema()).toEqual(before);
    });
  });
});
