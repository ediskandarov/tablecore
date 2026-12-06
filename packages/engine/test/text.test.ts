import { describe, expect, test } from "bun:test";

import { fieldValue } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import {
  nonString,
  stamped,
  textWithLoneSurrogate,
  untyped,
  wellFormedText,
  withNotes,
} from "./support.ts";

const rejection = (write: () => unknown) => {
  try {
    write();
  } catch (error) {
    return error;
  }
  throw new Error("expected the write to be rejected");
};

describe("text", () => {
  test("a text Value written with createRecord reads back", () => {
    withNotes((table) => {
      const { result } = table.apply({ type: "createRecord", values: { title: "hello" } });

      expect(table.read(result.recordId)).toEqual({
        id: result.recordId,
        version: result.version,
        ...stamped,
        title: "hello",
        body: null,
      });
    });
  });

  test("any well-formed string, including '', whitespace and NFD, reads back exactly", () => {
    fc.assert(
      fc.property(wellFormedText, (text) => {
        withNotes((table) => {
          const { result } = table.apply({ type: "createRecord", values: {} });
          table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { title: text },
          });

          expect(table.read(result.recordId)["title"]).toBe(text);
        });
      }),
    );
  });

  test("a string with a lone surrogate or a non-string is rejected, naming the Field", () => {
    fc.assert(
      fc.property(wellFormedText, fc.oneof(textWithLoneSurrogate, nonString), (before, bad) => {
        withNotes((table) => {
          const { result } = table.apply({ type: "createRecord", values: { title: before } });
          const read = table.read(result.recordId);

          const error = rejection(() =>
            untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { title: bad },
            }),
          );

          expect(error).toBeInstanceOf(ZodError);
          expect(error instanceof ZodError && error.issues.map((issue) => issue.path)).toEqual([
            ["values", "title"],
          ]);
          expect(table.read(result.recordId)).toEqual(read);
        });
      }),
    );
  });

  test("null clears a Value", () => {
    fc.assert(
      fc.property(wellFormedText, (text) => {
        withNotes((table) => {
          const { result } = table.apply({ type: "createRecord", values: { title: text } });
          table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { title: null },
          });

          expect(table.read(result.recordId)["title"]).toBeNull();
        });
      }),
    );
  });

  test("a Field never written has no Value, distinct from ''", () => {
    withNotes((table) => {
      const unwritten = table.apply({ type: "createRecord", values: {} }).result.recordId;
      const empty = table.apply({ type: "createRecord", values: { title: "" } }).result.recordId;

      expect(table.read(unwritten)["title"]).toBeNull();
      expect(table.read(empty)["title"]).toBe("");
    });
  });

  test("round-trip fidelity: a write is rejected and changes nothing, or reads back normalized", () => {
    const normalize = fieldValue.text.nullable();
    const anyInput = fc.oneof(wellFormedText, textWithLoneSurrogate, nonString, fc.constant(null));

    fc.assert(
      fc.property(fc.option(wellFormedText), anyInput, (before, input) => {
        withNotes((table, doc) => {
          const { result } = table.apply({ type: "createRecord", values: { title: before } });
          expect(doc.checkInvariants()).toEqual([]);
          const previous = table.read(result.recordId);

          let rejected = false;
          try {
            untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { title: input },
            });
          } catch (error) {
            expect(error).toBeInstanceOf(ZodError);
            rejected = true;
          }

          const read = table.read(result.recordId);
          if (rejected) {
            expect(read).toEqual(previous);
          } else {
            expect(read["title"]).toBe(normalize.parse(input));
            expect(read["title"]).toBe(normalize.parse(read["title"]));
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
