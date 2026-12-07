import { describe, expect, test } from "bun:test";

import type { Document } from "@tablecore/engine";
import type { RecordId } from "@tablecore/schema";
import fc from "fast-check";

import { compareCodePoints } from "../src/rules.ts";
import { described, inBrowser, onServer, sequentially, withDocument } from "./support.ts";

const lastOfPlane = String.fromCodePoint(0xffff);

const textPool = ["", "a", "A", "ab", "é", "\u{1f600}", lastOfPlane];
const urlPool = ["https://a.io", "https://b.io/x", "http://A.io"];
const emailPool = ["a@b.io", "B@b.io", "c@d.io"];
const numberPool = [-1e10, -1.5, 0, 1, 2, 1e10, Number.MAX_SAFE_INTEGER];
const datePool = ["0001-01-01", "2024-02-29", "2026-01-01", "9999-12-31"];

const start = Date.parse("2026-03-01T00:00:00.000Z");
const timePool = [-1, 0, 1, 2, 1000, 1001, 2000, 3000].map((offset) =>
  new Date(start + offset).toISOString(),
);

const anyOf = <T>(values: readonly T[]) => fc.constantFrom(...values);

const maybe = <T>(values: readonly T[]) => fc.option(anyOf(values), { freq: 3 });

const dataArb = fc.record({
  others: fc.integer({ min: 1, max: 4 }),
  records: fc.array(
    fc.record({
      values: fc.record({
        t: maybe(textPool),
        u: maybe(urlPool),
        e: maybe(emailPool),
        n: maybe(numberPool),
        d: maybe(datePool),
        c: fc.option(fc.boolean(), { freq: 3 }),
      }),
      theirs: fc.uniqueArray(fc.nat({ max: 3 }), { maxLength: 3 }),
      tick: fc.constantFrom(0, 0, 1, 1000),
    }),
    { maxLength: 12 },
  ),
  updates: fc.array(
    fc.record({
      target: fc.nat(),
      mine: fc.uniqueArray(fc.nat({ max: 12 }), { maxLength: 3 }),
      tick: fc.constantFrom(0, 1, 1000),
    }),
    { maxLength: 6 },
  ),
});

type Data = typeof dataArb extends fc.Arbitrary<infer T> ? T : never;

const condition = (op: string, value?: fc.Arbitrary<unknown>) =>
  value === undefined ? fc.constant({ op }) : value.map((given) => ({ op, value: given }));

const textual = (pool: readonly string[], parts: readonly string[]) => [
  condition("eq", anyOf([...pool, "zz"])),
  condition("contains", anyOf(parts)),
  condition("isEmpty"),
];

const ids = fc.integer({ min: 1, max: 14 });

const explicit = (...conditions: fc.Arbitrary<unknown>[]) =>
  fc.array(fc.oneof(...conditions), { maxLength: 2 });

const textParts = ["a", "A", "b", "é", "\u{1f600}", lastOfPlane];

const numberGiven = anyOf([...numberPool, 0.5, -0, 3, 1e300]);

const timed = (pool: readonly string[]) =>
  explicit(...["eq", "before", "after"].map((op) => condition(op, anyOf(pool))));

const filterValues: Record<string, fc.Arbitrary<unknown>> = {
  t: fc.oneof(anyOf(["", ...textParts]), explicit(...textual(textPool, textParts))),
  u: fc.oneof(anyOf(["", "a.io", "https", "A"]), explicit(...textual(urlPool, ["a.io", "A"]))),
  e: fc.oneof(anyOf(["", "@", "b.io", "B"]), explicit(...textual(emailPool, ["@", "B"]))),
  n: fc.oneof(
    fc.tuple(
      fc.option(numberGiven, { nil: undefined }),
      fc.option(numberGiven, { nil: undefined }),
    ),
    explicit(...["eq", "lt", "lte", "gt", "gte"].map((op) => condition(op, numberGiven))),
  ),
  d: timed([...datePool, "2025-06-15"]),
  c: fc.oneof(fc.boolean(), explicit(condition("eq", fc.boolean()))),
  theirs: explicit(condition("includes", fc.integer({ min: 1, max: 5 })), condition("isEmpty")),
  mine: explicit(condition("includes", ids), condition("isEmpty")),
  id: explicit(condition("in", fc.uniqueArray(ids, { maxLength: 5 }))),
  created_at: timed(timePool),
  updated_at: timed(timePool),
};

const columnFilterArb = fc.oneof(
  ...Object.entries(filterValues).map(([id, value]) =>
    value.map((given) => ({ id, value: given })),
  ),
);

const sortable = ["t", "u", "e", "n", "d", "c", "id", "created_at", "updated_at"];

const gridStateArb = fc.record({
  sorting: fc.uniqueArray(fc.record({ id: anyOf(sortable), desc: fc.boolean() }), {
    selector: ({ id }) => id,
    maxLength: 3,
  }),
  columnFilters: fc.uniqueArray(columnFilterArb, { selector: ({ id }) => id, maxLength: 3 }),
  pagination: fc.record({
    pageIndex: fc.oneof(fc.nat({ max: 3 }), fc.integer({ min: 4, max: 1_000 })),
    pageSize: fc.oneof(fc.integer({ min: 1, max: 5 }), fc.constant(500)),
  }),
});

const build = async (doc: Document, data: Data, clock: { reading: number }) => {
  const others = await doc.apply({
    type: "createTable",
    name: "others",
    label: "Others",
    fields: [{ name: "label", label: "Label", fieldType: "text" }],
  });
  const things = await doc.apply({
    type: "createTable",
    name: "things",
    label: "Things",
    fields: [
      { name: "t", label: "Text", fieldType: "text" },
      { name: "u", label: "Url", fieldType: "url" },
      { name: "e", label: "Email", fieldType: "email" },
      { name: "n", label: "Number", fieldType: "number" },
      { name: "d", label: "Date", fieldType: "date" },
      { name: "c", label: "Checkbox", fieldType: "checkbox" },
      { name: "theirs", label: "Theirs", fieldType: "link", targetTableId: others.result.tableId },
    ],
  });
  await doc.apply({
    type: "addField",
    tableId: things.result.tableId,
    name: "mine",
    label: "Mine",
    fieldType: "link",
    targetTableId: things.result.tableId,
  });
  const otherTable = await doc.table(others.result.tableId);
  const otherIds = await sequentially(Array.from({ length: data.others }), async () => {
    const { result } = await otherTable.apply({ type: "createRecord", values: { label: "x" } });
    return result.recordId;
  });
  const { meta } = await described(doc, "things");
  const table = await doc.table(meta.id);
  const thingIds: RecordId[] = [];
  for (const { values, theirs, tick } of data.records) {
    clock.reading += tick;
    const links = theirs.flatMap((index) => otherIds.slice(index, index + 1));
    const { result } = await table.apply({
      type: "createRecord",
      values: { ...values, theirs: links },
    });
    thingIds.push(result.recordId);
  }
  for (const { target, mine, tick } of data.updates) {
    const updated = thingIds[target % Math.max(thingIds.length, 1)];
    if (updated === undefined) continue;
    clock.reading += tick;
    await table.apply({
      type: "updateRecord",
      recordId: updated,
      expectedVersion: (await table.read(updated)).version,
      values: { mine: [...new Set(mine.flatMap((index) => thingIds.slice(index, index + 1)))] },
    });
  }
  return { table, records: await sequentially(thingIds, (id) => table.read(id)) };
};

const deep = process.env["TABLECORE_DEEP_TESTS"] === "1";
const numRuns = deep ? 500 : 100;

describe("a grid driven by the adapter shows what TanStack Table shows with all Records in the browser", () => {
  test("the rows, their Values and the row count are equal for every grid state", async () => {
    await fc.assert(
      fc.asyncProperty(
        dataArb,
        fc.array(gridStateArb, { minLength: 1, maxLength: 5 }),
        (data, states) => {
          const clock = { reading: start };
          return withDocument(
            async (doc) => {
              const { table, records } = await build(doc, data, clock);
              const { meta, revision } = await described(doc, "things");
              for (const state of states) {
                expect({ state, grid: await onServer(table, meta, revision, state) }).toEqual({
                  state,
                  grid: inBrowser(meta, records, state),
                });
              }
            },
            () => clock.reading,
          );
        },
      ),
      { numRuns },
    );
  });
});

describe("a Record with no Value comes last in either direction and the next key orders it", () => {
  const values = [
    { a: null, b: 2 },
    { a: 1, b: 1 },
    { a: null, b: 1 },
    { a: 2, b: null },
    { a: null, b: null },
    { a: 1, b: 2 },
  ];

  test.each([
    [false, false, ["2", "6", "4", "3", "1", "5"]],
    [false, true, ["6", "2", "4", "1", "3", "5"]],
    [true, false, ["4", "2", "6", "3", "1", "5"]],
    [true, true, ["4", "6", "2", "1", "3", "5"]],
  ])("a desc %p, then b desc %p", async (aDesc, bDesc, ids) => {
    await withDocument(async (doc) => {
      await doc.apply({
        type: "createTable",
        name: "pairs",
        label: "Pairs",
        fields: [
          { name: "a", label: "A", fieldType: "number" },
          { name: "b", label: "B", fieldType: "number" },
        ],
      });
      const { meta, revision } = await described(doc, "pairs");
      const pairs = await doc.table(meta.id);
      const records = await sequentially(values, async (value) => {
        const { result } = await pairs.apply({ type: "createRecord", values: value });
        return pairs.read(result.recordId);
      });
      const state = {
        sorting: [
          { id: "a", desc: aDesc },
          { id: "b", desc: bDesc },
        ],
        columnFilters: [],
        pagination: { pageIndex: 0, pageSize: 10 },
      };
      const server = await onServer(pairs, meta, revision, state);
      expect(server.ids).toEqual(ids);
      expect(server).toEqual(inBrowser(meta, records, state));
    });
  });
});

describe("text compares exactly and sorts by code point in the browser as on the server", () => {
  const someText = fc.oneof(
    fc.string({ unit: "binary", maxLength: 3 }),
    anyOf(["", "a", "A", "é", "\u{1f600}", lastOfPlane, "\u{10ffff}"]),
  );

  test("contains, eq and sort on any text are equal", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.option(someText, { freq: 4 }), { maxLength: 10 }),
        someText,
        fc.boolean(),
        fc.constantFrom("contains", "eq", undefined),
        (titles, given, desc, op) =>
          withDocument(async (doc) => {
            await doc.apply({
              type: "createTable",
              name: "notes",
              label: "Notes",
              fields: [{ name: "title", label: "Title", fieldType: "text" }],
            });
            const { meta, revision } = await described(doc, "notes");
            const notes = await doc.table(meta.id);
            const records = await sequentially(titles, async (title) => {
              const { result } = await notes.apply({ type: "createRecord", values: { title } });
              return notes.read(result.recordId);
            });
            const value =
              op === "contains" ? given : op === "eq" ? [{ op, value: given }] : undefined;
            const state = {
              sorting: [{ id: "title", desc }],
              columnFilters: value === undefined ? [] : [{ id: "title", value }],
              pagination: { pageIndex: 0, pageSize: 500 },
            };
            expect(await onServer(notes, meta, revision, state)).toEqual(
              inBrowser(meta, records, state),
            );
          }),
      ),
      { numRuns },
    );
  });

  test("an astral character sorts after every character of the Basic Multilingual Plane", () => {
    expect(compareCodePoints("\u{1f600}", lastOfPlane)).toBeGreaterThan(0);
    expect(compareCodePoints("a\u{1f600}", "a")).toBeGreaterThan(0);
    expect(compareCodePoints("", "")).toBe(0);
    expect("\u{1f600}" < lastOfPlane).toBe(true);
  });
});
