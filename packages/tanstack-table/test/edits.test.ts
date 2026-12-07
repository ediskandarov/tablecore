import { describe, expect, test } from "bun:test";

import { ConflictError } from "@tablecore/engine";
import fc from "fast-check";
import { z, ZodError } from "zod";

import * as adapter from "../src/index.ts";
import { updateOf } from "../src/index.ts";
import { issuePaths, rejectionOf, untyped, untypedGrid, withTasks } from "./support.ts";

const garbage = fc
  .anything({ withBigInt: true, withDate: true, withMap: true, withSet: true })
  .filter((value) => value !== undefined);

const isLinkToRecords = (value: unknown) =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.every((id) => Number.isSafeInteger(id) && id > 0);

const editArb = fc.oneof(
  fc.record({
    column: fc.constant("title"),
    value: fc.oneof(fc.string(), fc.constant(null), garbage),
  }),
  fc.record({
    column: fc.constant("estimate"),
    value: fc.oneof(fc.double(), fc.integer(), fc.constant(-0), fc.constant(null), garbage),
  }),
  fc.record({
    column: fc.constant("done"),
    value: fc.oneof(fc.boolean(), fc.constant(null), garbage),
  }),
  fc.record({
    column: fc.constant("due"),
    value: fc.oneof(fc.constantFrom("2026-01-01", "2024-02-29", "2026-02-30", "26-1-1"), garbage),
  }),
  fc.record({
    column: fc.constant("site"),
    value: fc.oneof(fc.constantFrom("https://a.io", "ftp://a.io", "https://u:p@a.io"), garbage),
  }),
  fc.record({
    column: fc.constant("mail"),
    value: fc.oneof(fc.constantFrom("a@b.io", "a@b", "@b.io"), garbage),
  }),
  fc.record({
    column: fc.constant("parent"),
    value: fc.oneof(
      fc.constantFrom([], [1], [1, 1], [0], ["1"], null),
      garbage.filter((value) => !isLinkToRecords(value)),
    ),
  }),
);

describe("a cell edit becomes an updateRecord with the Record's Version", () => {
  test("a Value the Field takes applies and reads back; any other is a ZodError at its Field before sending", async () => {
    await fc.assert(
      fc.asyncProperty(editArb, ({ column, value }) =>
        withTasks(async ({ tasks, meta }) => {
          const { result } = await tasks.apply({ type: "createRecord", values: { title: "a" } });
          const record = await tasks.read(result.recordId);
          const raw = {
            type: "updateRecord",
            recordId: record.id,
            expectedVersion: record.version,
            values: { [column]: value },
          };
          let edit;
          try {
            edit = updateOf(meta, record, column, value);
          } catch (error) {
            expect(error).toBeInstanceOf(ZodError);
            const fields = z.array(z.array(z.unknown())).parse(issuePaths(error));
            expect(fields.map((path) => path.slice(0, 2))).toEqual(
              fields.map(() => ["values", column]),
            );
            expect(await rejectionOf(() => untyped(tasks).apply(raw))).toBeInstanceOf(ZodError);
            expect(await tasks.read(record.id)).toEqual(record);
            return;
          }
          expect(edit).toMatchObject({
            type: "updateRecord",
            recordId: record.id,
            expectedVersion: record.version,
          });
          const applied = await tasks.apply(edit);
          const written = await tasks.read(record.id);
          expect(written.version).toBe(applied.result.version);
          expect(written[column]).toEqual(edit.values[column] ?? null);
        }),
      ),
      { numRuns: 200 },
    );
  });

  test("an edit built from a stale Record is refused with a ConflictError", async () => {
    await withTasks(async ({ tasks, meta }) => {
      const { result } = await tasks.apply({ type: "createRecord", values: { title: "a" } });
      const stale = await tasks.read(result.recordId);
      await tasks.apply(updateOf(meta, stale, "title", "b"));
      const error = await rejectionOf(() => tasks.apply(updateOf(meta, stale, "estimate", 1)));
      expect(error).toBeInstanceOf(ConflictError);
      expect(await tasks.read(result.recordId)).toMatchObject({ title: "b", estimate: null });
    });
  });

  test("an edit with no Value is a ZodError at its Field: null clears a Value", async () => {
    await withTasks(async ({ tasks, meta }) => {
      const { result } = await tasks.apply({ type: "createRecord", values: { title: "a" } });
      const record = await tasks.read(result.recordId);
      const error = await rejectionOf(() => updateOf(meta, record, "title", undefined));
      expect(issuePaths(error)).toEqual([["values", "title"]]);
      await tasks.apply(updateOf(meta, record, "title", null));
      expect(await tasks.read(record.id)).toMatchObject({ title: null });
    });
  });

  test.each(["id", "version", "created_at", "updated_at", "nope"])(
    "an edit of %s is a ZodError at its path in values",
    async (column) => {
      await withTasks(async ({ tasks, meta }) => {
        const { result } = await tasks.apply({ type: "createRecord", values: {} });
        const record = await tasks.read(result.recordId);
        const error = await rejectionOf(() =>
          untypedGrid(adapter).updateOf(meta, record, column, 1),
        );
        expect(error).toBeInstanceOf(ZodError);
        expect(issuePaths(error)).toEqual([["values", column]]);
      });
    },
  );
});
