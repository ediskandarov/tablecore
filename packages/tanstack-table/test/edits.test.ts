import { describe, expect, test } from "bun:test";

import { ConflictError, type Table, UnknownIdError } from "@tablecore/engine";
import fc from "fast-check";
import { z, ZodError } from "zod";

import * as adapter from "../src/index.ts";
import { deleteOf, updateOf } from "../src/index.ts";
import { nonEmpty } from "../src/rules.ts";
import {
  issuePaths,
  rejectionOf,
  sequentially,
  untyped,
  untypedGrid,
  withTasks,
} from "./support.ts";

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

const createTasks = async (tasks: Table, parents: readonly (readonly number[])[]) => {
  const ids = await sequentially(parents, async (_, index) => {
    const { result } = await tasks.apply({ type: "createRecord", values: { title: `t${index}` } });
    return result.recordId;
  });
  await sequentially(parents.entries(), async ([index, targets]) => {
    const recordId = ids[index];
    if (recordId === undefined || targets.length === 0) return;
    const { version } = await tasks.read(recordId);
    await tasks.apply({
      type: "updateRecord",
      recordId,
      expectedVersion: version,
      values: { parent: targets.flatMap((target) => ids[target] ?? []) },
    });
  });
  return sequentially(ids, (id) => tasks.read(id));
};

const allRecords = async (tasks: Table) =>
  (await tasks.query({ page: { index: 0, size: 500 } })).records;

const closedUnderIncomingLinks = (
  parents: readonly (readonly number[])[],
  seeds: readonly number[],
) => {
  const closed = [...seeds];
  let grown = true;
  while (grown) {
    grown = false;
    for (const [index, targets] of parents.entries()) {
      if (!closed.includes(index) && targets.some((target) => closed.includes(target))) {
        closed.push(index);
        grown = true;
      }
    }
  }
  return closed;
};

const deletionArb = fc.integer({ min: 1, max: 6 }).chain((count) =>
  fc.record({
    parents: fc.array(fc.uniqueArray(fc.nat({ max: count - 1 }), { maxLength: count }), {
      minLength: count,
      maxLength: count,
    }),
    seeds: fc.uniqueArray(fc.nat({ max: count - 1 }), { minLength: 1, maxLength: count }),
  }),
);

describe("the selected Records become one Batch of deleteRecord", () => {
  test("a selection no other Record links to is deleted with table.apply; every other Record is unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(deletionArb, ({ parents, seeds }) =>
        withTasks(async ({ tasks }) => {
          const records = await createTasks(tasks, parents);
          const chosen = closedUnderIncomingLinks(parents, seeds);
          const selection = nonEmpty(chosen.flatMap((index) => records[index] ?? []));
          const others = records.filter((_, index) => !chosen.includes(index));

          const batch = deleteOf(selection);
          expect(batch).toEqual<unknown>({
            type: "batch",
            operations: selection.map(({ id, version }) => ({
              type: "deleteRecord",
              recordId: id,
              expectedVersion: version,
            })),
          });
          const { result } = await tasks.apply(batch);
          expect(result).toEqual<unknown>(selection.map(() => ({})));

          for (const { id } of selection) {
            expect(await rejectionOf(() => tasks.read(id))).toBeInstanceOf(UnknownIdError);
          }
          expect(await allRecords(tasks)).toEqual(others);
          expect(await sequentially(others, ({ id }) => tasks.read(id))).toEqual(others);
        }),
      ),
      { numRuns: 100 },
    );
  });

  test("two Records that link each other are deleted by one deleteOf and come back with one undo", async () => {
    await withTasks(async ({ doc, tasks }) => {
      const pair = nonEmpty(await createTasks(tasks, [[1], [0]]));
      const { seq } = await tasks.apply(deleteOf(pair));
      expect(await allRecords(tasks)).toEqual([]);
      await doc.apply({ type: "undo", seq });
      expect(await allRecords(tasks)).toEqual([...pair]);
    });
  });

  test("a stale Record is refused with reason version, a Record linked from outside the selection with reason linked, a gone Record with UnknownIdError; the Document is unchanged", async () => {
    await withTasks(async ({ tasks, meta }) => {
      const [child, parent, other] = await createTasks(tasks, [[1], [], []]);
      if (child === undefined || parent === undefined || other === undefined) {
        throw new Error("three Records are created");
      }
      await tasks.apply(updateOf(meta, other, "title", "changed"));
      const before = await allRecords(tasks);

      const stale = await rejectionOf(() => tasks.apply(deleteOf([child, other])));
      expect(stale).toBeInstanceOf(ConflictError);
      expect(stale).toMatchObject({ conflict: { reason: "version", recordId: other.id } });
      expect(await allRecords(tasks)).toEqual(before);

      const linked = await rejectionOf(() => tasks.apply(deleteOf([parent])));
      expect(linked).toBeInstanceOf(ConflictError);
      expect(linked).toMatchObject({ conflict: { reason: "linked", recordId: parent.id } });
      expect(await allRecords(tasks)).toEqual(before);

      await tasks.apply(deleteOf([child]));
      const after = await allRecords(tasks);
      expect(await rejectionOf(() => tasks.apply(deleteOf([child])))).toBeInstanceOf(
        UnknownIdError,
      );
      expect(await allRecords(tasks)).toEqual(after);
    });
  });

  test("a Record listed twice is a ZodError at its second position", async () => {
    await withTasks(async ({ tasks }) => {
      const [a, b] = await createTasks(tasks, [[], []]);
      if (a === undefined || b === undefined) throw new Error("two Records are created");
      const error = await rejectionOf(() => deleteOf([a, b, a]));
      expect(error).toBeInstanceOf(ZodError);
      expect(issuePaths(error)).toEqual([[2, "id"]]);
    });
  });

  test.each([
    ["id", 0],
    ["id", -1],
    ["id", 1.5],
    ["id", "1"],
    ["id", undefined],
    ["version", 0],
    ["version", 1.5],
    ["version", "1"],
    ["version", undefined],
  ])("%s %p is a ZodError at its path in the list", async (key, value) => {
    await withTasks(async ({ tasks }) => {
      const [a, b] = await createTasks(tasks, [[], []]);
      const error = await rejectionOf(() =>
        untypedGrid(adapter).deleteOf([a, { ...b, [key]: value }]),
      );
      expect(error).toBeInstanceOf(ZodError);
      expect(issuePaths(error)).toEqual([[1, key]]);
    });
  });
});
