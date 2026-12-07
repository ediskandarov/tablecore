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

const rejection = async (write: () => Promise<unknown>) => {
  try {
    await write();
  } catch (error) {
    return error;
  }
  throw new Error("expected the write to be rejected");
};

describe("text", () => {
  test("a text Value written with createRecord reads back", async () => {
    await withNotes(async (table) => {
      const { result } = await table.apply({ type: "createRecord", values: { title: "hello" } });

      expect(await table.read(result.recordId)).toEqual({
        id: result.recordId,
        version: result.version,
        ...stamped,
        title: "hello",
        body: null,
      });
    });
  });

  test("any well-formed string, including '', whitespace and NFD, reads back exactly", async () => {
    await fc.assert(
      fc.asyncProperty(wellFormedText, async (text) => {
        await withNotes(async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: {} });
          await table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { title: text },
          });

          expect((await table.read(result.recordId))["title"]).toBe(text);
        });
      }),
    );
  });

  test("a string with a lone surrogate or a non-string is rejected, naming the Field", async () => {
    await fc.assert(
      fc.asyncProperty(
        wellFormedText,
        fc.oneof(textWithLoneSurrogate, nonString),
        async (before, bad) => {
          await withNotes(async (table) => {
            const { result } = await table.apply({
              type: "createRecord",
              values: { title: before },
            });
            const read = await table.read(result.recordId);

            const error = await rejection(() =>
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
            expect(await table.read(result.recordId)).toEqual(read);
          });
        },
      ),
    );
  });

  test("null clears a Value", async () => {
    await fc.assert(
      fc.asyncProperty(wellFormedText, async (text) => {
        await withNotes(async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: { title: text } });
          await table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { title: null },
          });

          expect((await table.read(result.recordId))["title"]).toBeNull();
        });
      }),
    );
  });

  test("a Field never written has no Value, distinct from ''", async () => {
    await withNotes(async (table) => {
      const unwritten = (await table.apply({ type: "createRecord", values: {} })).result.recordId;
      const empty = (await table.apply({ type: "createRecord", values: { title: "" } })).result
        .recordId;

      expect((await table.read(unwritten))["title"]).toBeNull();
      expect((await table.read(empty))["title"]).toBe("");
    });
  });

  test("round-trip fidelity: a write is rejected and changes nothing, or reads back normalized", async () => {
    const normalize = fieldValue.text.nullable();
    const anyInput = fc.oneof(wellFormedText, textWithLoneSurrogate, nonString, fc.constant(null));

    await fc.assert(
      fc.asyncProperty(fc.option(wellFormedText), anyInput, async (before, input) => {
        await withNotes(async (table, doc) => {
          const { result } = await table.apply({ type: "createRecord", values: { title: before } });
          expect(await doc.checkInvariants()).toEqual([]);
          const previous = await table.read(result.recordId);

          let rejected = false;
          try {
            await untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { title: input },
            });
          } catch (error) {
            expect(error).toBeInstanceOf(ZodError);
            rejected = true;
          }

          const read = await table.read(result.recordId);
          if (rejected) {
            expect(read).toEqual(previous);
          } else {
            expect(read["title"]).toBe(normalize.parse(input));
            expect(read["title"]).toBe(normalize.parse(read["title"]));
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
