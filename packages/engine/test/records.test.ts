import { describe, expect, test } from "bun:test";

import { UnknownIdError } from "@tablecore/engine";
import { recordId, tableId } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import { stamped, untyped, versionAt, wellFormedText, withNotes } from "./support.ts";

const rejection = (attempt: () => unknown) => {
  try {
    attempt();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
};

describe("records", () => {
  test("updateRecord leaves Fields missing from values unchanged", () => {
    const text = fc.option(wellFormedText);
    fc.assert(
      fc.property(text, text, text, (title, body, newTitle) => {
        withNotes((table, doc) => {
          const { result } = table.apply({ type: "createRecord", values: { title, body } });

          const updated = table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { title: newTitle },
          });

          expect(table.read(result.recordId)).toEqual({
            id: result.recordId,
            version: versionAt(updated.seq),
            ...stamped,
            title: newTitle,
            body,
          });
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("read returns id, version and the Record times first, then the Fields in their order", () => {
    withNotes((table) => {
      const { result } = table.apply({ type: "createRecord", values: { body: "b", title: "t" } });

      expect(Object.keys(table.read(result.recordId))).toEqual([
        "id",
        "version",
        "created_at",
        "updated_at",
        "title",
        "body",
      ]);
    });
  });

  test("an unknown Field name is rejected and the Record is unchanged", () => {
    withNotes((table) => {
      const { result } = table.apply({ type: "createRecord", values: { title: "kept" } });
      const before = table.read(result.recordId);

      const error = rejection(() =>
        untyped(table).apply({
          type: "updateRecord",
          recordId: result.recordId,
          expectedVersion: result.version,
          values: { title: "lost", subtitle: "x" },
        }),
      );

      expect(error).toBeInstanceOf(ZodError);
      expect(error instanceof ZodError && error.issues).toMatchObject([
        { code: "unrecognized_keys", keys: ["subtitle"], path: ["values"] },
      ]);
      expect(table.read(result.recordId)).toEqual(before);
    });
  });

  test("an unknown tableId is rejected with an error distinct from ZodError", () => {
    withNotes((_, doc) => {
      const error = rejection(() => doc.table(tableId.parse(999)));

      expect(error).toBeInstanceOf(UnknownIdError);
      expect(error).not.toBeInstanceOf(ZodError);
    });
  });

  test("an unknown recordId is rejected with an error distinct from ZodError", () => {
    withNotes((table, doc) => {
      const read = rejection(() => table.read(recordId.parse(999)));
      const update = rejection(() =>
        table.apply({
          type: "updateRecord",
          recordId: recordId.parse(999),
          expectedVersion: versionAt(1),
          values: { title: "x" },
        }),
      );

      for (const error of [read, update]) {
        expect(error).toBeInstanceOf(UnknownIdError);
        expect(error).not.toBeInstanceOf(ZodError);
      }
      expect(doc.checkInvariants()).toEqual([]);
    });
  });
});
