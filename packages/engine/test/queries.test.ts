import { describe, expect, test } from "bun:test";

import { ConflictError, type Document, openDocument, UnknownIdError } from "@tablecore/engine";
import { type RecordId, recordId, revision } from "@tablecore/schema";
import fc from "fast-check";
import { z, ZodError } from "zod";

import { compareCodePoints, expectedQuery } from "./queryModel.ts";
import {
  issuePaths,
  rejectionOf,
  sequentially,
  testClock,
  untypedQuery,
  withNotes,
} from "./support.ts";

const othersTable = {
  type: "createTable",
  name: "others",
  label: "Others",
  fields: [{ name: "label", label: "Label", fieldType: "text" }],
} as const;

const lastOfPlane = String.fromCodePoint(0xffff);

const textPool = ["", "a", "A", "é", "\u{1f600}", lastOfPlane];
const urlPool = ["https://a.io", "https://b.io/x", "http://A.io"];
const emailPool = ["a@b.io", "B@b.io", "c@d.io"];
const numberPool = [-1e10, -1.5, 0, 1, 2, 1e10, Number.MAX_SAFE_INTEGER];
const datePool = ["0001-01-01", "2024-02-29", "2026-01-01", "9999-12-31"];

const start = Date.parse("2026-03-01T00:00:00.000Z");
const timePool = [-1, 0, 1, 2, 1000, 1001, 2000, 3000].map((offset) =>
  new Date(start + offset).toISOString(),
);

const maybe = <T>(values: readonly T[]) => fc.option(fc.constantFrom(...values), { freq: 3 });

const columnValuesArb = fc.record({
  t: maybe(textPool),
  u: maybe(urlPool),
  e: maybe(emailPool),
  n: maybe(numberPool),
  d: maybe(datePool),
  c: fc.option(fc.boolean(), { freq: 3 }),
});

const tickArb = fc.constantFrom(0, 0, 1, 1000);

const dataArb = fc.record({
  others: fc.integer({ min: 1, max: 4 }),
  goneOthers: fc.subarray([0, 1, 2, 3]),
  records: fc.array(
    fc.record({
      values: columnValuesArb,
      theirs: fc.uniqueArray(fc.nat({ max: 3 }), { maxLength: 3 }),
      tick: tickArb,
    }),
    { maxLength: 12 },
  ),
  updates: fc.array(
    fc.record({
      target: fc.nat(),
      mine: fc.uniqueArray(fc.nat({ max: 12 }), { maxLength: 3 }),
      title: fc.option(maybe(textPool), { nil: undefined }),
      tick: tickArb,
    }),
    { maxLength: 6 },
  ),
});

type Data = typeof dataArb extends fc.Arbitrary<infer T> ? T : never;

const condition = <T>(field: string, op: string, value?: fc.Arbitrary<T>) =>
  value === undefined
    ? fc.constant({ field, op })
    : value.map((given) => ({ field, op, value: given }));

const anyOf = <T>(values: readonly T[]) => fc.constantFrom(...values);

const textual = (field: string, pool: readonly string[], parts: readonly string[]) => [
  condition(field, "eq", anyOf([...pool, "zz"])),
  condition(field, "contains", anyOf(parts)),
  condition(field, "isEmpty"),
];

const ids = fc.integer({ min: 1, max: 14 });

const conditionArb = fc.oneof(
  ...textual("t", textPool, ["a", "A", "b", "é", "\u{1f600}", lastOfPlane]),
  ...textual("u", urlPool, ["a.io", "https", "A"]),
  ...textual("e", emailPool, ["@", "b.io", "B"]),
  ...["eq", "lt", "lte", "gt", "gte"].map((op) =>
    condition("n", op, anyOf([...numberPool, 0.5, -0, 3, 1e300])),
  ),
  ...["eq", "before", "after"].map((op) => condition("d", op, anyOf([...datePool, "2025-06-15"]))),
  ...["created_at", "updated_at"].flatMap((field) =>
    ["eq", "before", "after"].map((op) => condition(field, op, anyOf(timePool))),
  ),
  condition("c", "eq", fc.boolean()),
  condition("theirs", "includes", fc.integer({ min: 1, max: 5 })),
  condition("theirs", "isEmpty"),
  condition("mine", "includes", ids),
  condition("mine", "isEmpty"),
  condition("id", "in", fc.uniqueArray(ids, { maxLength: 5 })),
);

const sortable = ["t", "u", "e", "n", "d", "c", "id", "created_at", "updated_at"];

const sortArb = fc.uniqueArray(
  fc.record({ field: anyOf(sortable), desc: fc.option(fc.boolean(), { nil: undefined }) }),
  { selector: ({ field }) => field, maxLength: 3 },
);

const pageArb = fc.record({
  index: fc.oneof(fc.nat({ max: 3 }), fc.integer({ min: 4, max: 1_000 })),
  size: fc.oneof(fc.integer({ min: 1, max: 5 }), fc.constant(500)),
});

const queryArb = fc
  .record({
    filter: fc.array(conditionArb, { maxLength: 3 }),
    sort: sortArb,
    page: pageArb,
  })
  .map(({ filter, sort, page }) => ({
    ...(filter.length === 0 ? {} : { filter }),
    sort: sort.map(({ field, desc }) => (desc === undefined ? { field } : { field, desc })),
    page,
  }));

type Built = {
  doc: Document;
  query: (input: unknown) => Promise<unknown>;
  records: () => Promise<{ id: RecordId }[]>;
};

const build = async (data: Data): Promise<Built> => {
  const clock = { reading: start };
  const doc = await openDocument(":memory:", { clock: () => clock.reading });
  const others = await doc.apply(othersTable);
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
  const created = await sequentially(Array.from({ length: data.others }), () =>
    otherTable.apply({ type: "createRecord", values: { label: "x" } }),
  );
  for (const index of data.goneOthers) {
    const gone = created[index];
    if (gone !== undefined) await doc.apply({ type: "undo", seq: gone.seq });
  }
  const liveOthers = created
    .filter((_, index) => !data.goneOthers.includes(index))
    .map(({ result }) => result.recordId);
  const table = await doc.table(things.result.tableId);
  const thingIds: RecordId[] = [];
  for (const { values, theirs, tick } of data.records) {
    clock.reading += tick;
    const links = theirs.flatMap((index) => liveOthers.slice(index, index + 1));
    const { result } = await table.apply({
      type: "createRecord",
      values: { ...values, theirs: links },
    });
    thingIds.push(result.recordId);
  }
  const described = (await doc.schema()).tables.find(({ name }) => name === "things");
  if (described === undefined) throw new Error("things is described");
  const withMine = await doc.table(described.id);
  for (const { target, mine, title, tick } of data.updates) {
    const updated = thingIds[target % Math.max(thingIds.length, 1)];
    if (updated === undefined) continue;
    clock.reading += tick;
    const links = [...new Set(mine.flatMap((index) => thingIds.slice(index, index + 1)))];
    await withMine.apply({
      type: "updateRecord",
      recordId: updated,
      expectedVersion: (await table.read(updated)).version,
      values: { mine: links, ...(title === undefined ? {} : { t: title }) },
    });
  }
  return {
    doc,
    query: (input) => untypedQuery(table).query(input),
    records: () => sequentially(thingIds, (id) => table.read(id)),
  };
};

const resultShape = z.strictObject({
  records: z.array(z.object({ id: recordId }).loose()),
  rowCount: z.int(),
  revision: z.int(),
});

const deep = process.env["TABLECORE_DEEP_TESTS"] === "1";
const numRuns = deep ? 500 : 100;

const withBuilt = async (data: Data, run: (built: Built) => Promise<void>) => {
  const built = await build(data);
  try {
    await run(built);
  } finally {
    await built.doc.close();
  }
};

describe("a Query returns exactly the matching Records, in order, cut to the page", () => {
  test("every Query equals the model built from read and plain TypeScript", async () => {
    await fc.assert(
      fc.asyncProperty(
        dataArb,
        fc.array(queryArb, { minLength: 1, maxLength: 5 }),
        (data, queries) =>
          withBuilt(data, async ({ doc, query, records }) => {
            const all = await records();
            const { revision } = await doc.schema();
            for (const q of queries) {
              const expected = expectedQuery(all, q);
              expect({ q, result: await query(q) }).toEqual({
                q,
                result: { ...expected, revision },
              });
            }
          }),
      ),
      { numRuns },
    );
  });

  test("the pages of one Query hold every matching Record exactly once", async () => {
    await fc.assert(
      fc.asyncProperty(dataArb, queryArb, fc.integer({ min: 1, max: 4 }), (data, q, size) =>
        withBuilt(data, async ({ query }) => {
          const whole = resultShape.parse(await query({ ...q, page: { index: 0, size: 500 } }));
          const paged: RecordId[] = [];
          const pages = Math.ceil(whole.rowCount / size) + 1;
          for (let index = 0; index < pages; index++) {
            const page = resultShape.parse(await query({ ...q, page: { index, size } }));
            expect(page.rowCount).toBe(whole.rowCount);
            paged.push(...page.records.map(({ id }) => id));
          }
          expect(paged).toEqual(whole.records.map(({ id }) => id));
          expect(new Set(paged).size).toBe(whole.rowCount);
        }),
      ),
      { numRuns },
    );
  });

  test("a Query changes nothing: Revision, Journal, next seq and every Record stay as they were", async () => {
    await fc.assert(
      fc.asyncProperty(dataArb, fc.array(queryArb, { maxLength: 4 }), (data, queries) =>
        withBuilt(data, async ({ doc, query, records }) => {
          const probe = await doc.apply({
            type: "createTable",
            name: "probe",
            label: "Probe",
            fields: [],
          });
          const before = { schema: await doc.schema(), records: await records() };
          for (const q of queries) {
            await query(q);
            await rejectionOf(() => query({ ...q, expectedRevision: before.schema.revision + 1 }));
            await rejectionOf(() => query({ ...q, filter: [{ field: "nope", op: "isEmpty" }] }));
          }
          const after = { schema: await doc.schema(), records: await records() };
          expect(after).toEqual(before);
          expect(await doc.checkInvariants()).toEqual([]);
          const next = await doc.apply({ type: "undo", seq: probe.seq });
          expect<number>(next.seq).toBe(probe.seq + 1);
        }),
      ),
      { numRuns: deep ? 200 : 30 },
    );
  });
});

describe("text compares exactly and sorts by code point", () => {
  const someText = fc.oneof(
    fc.string({ unit: "binary", maxLength: 3 }),
    anyOf(["", "a", "A", "é", "\u{1f600}", lastOfPlane, "\u{10ffff}"]),
  );

  test("eq, contains and sort on any text equal the model", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.option(someText, { freq: 4 }), { maxLength: 10 }),
        someText,
        fc.boolean(),
        fc.constantFrom("eq", "contains", undefined),
        (titles, given, desc, op) =>
          withNotes(async (notes) => {
            const ids = await sequentially(titles, async (title) => {
              const { result } = await notes.apply({ type: "createRecord", values: { title } });
              return result.recordId;
            });
            const all = await sequentially(ids, (id) => notes.read(id));
            const filter =
              op === undefined || (op === "contains" && given === "")
                ? []
                : [{ field: "title", op, value: given }];
            const q = { filter, sort: [{ field: "title", desc }], page: { index: 0, size: 500 } };
            expect(await untypedQuery(notes).query(q)).toEqual({
              ...expectedQuery(all, q),
              revision: 1,
            });
          }),
      ),
      { numRuns },
    );
  });
});

describe("a Query reads the Document in call order", () => {
  test("a Query waits for the writes called before it and sees them", async () => {
    await withNotes(async (notes) => {
      const writes = [
        notes.apply({ type: "createRecord", values: { title: "b" } }),
        notes.apply({ type: "createRecord", values: { title: "a" } }),
      ];
      const queried = notes.query({ sort: [{ field: "title" }], page: { index: 0, size: 10 } });
      const created = await Promise.all(writes);
      const { records, rowCount } = await queried;
      expect(rowCount).toBe(2);
      expect(records.map(({ id }) => id)).toEqual(
        created.map(({ result }) => result.recordId).toReversed(),
      );
    });
  });

  test("a Query on a deleted Table rejects with UnknownIdError, after a stale Revision as for apply", async () => {
    await withNotes(async (notes, doc) => {
      const [described] = (await doc.schema()).tables;
      if (described === undefined) throw new Error("notes is described");
      const deleted = await doc.apply({ type: "deleteTable", tableId: described.id });
      expect(await rejectionOf(() => notes.query({ page: { index: 0, size: 1 } }))).toBeInstanceOf(
        UnknownIdError,
      );
      const stale = await rejectionOf(() =>
        notes.query({
          page: { index: 0, size: 1 },
          expectedRevision: revision.parse(deleted.revision - 1),
        }),
      );
      expect(stale instanceof ConflictError && stale.conflict).toEqual({
        reason: "revision",
        revision: deleted.revision,
      });
    });
  });
});

const tasksTable = {
  type: "createTable",
  name: "tasks",
  label: "Tasks",
  fields: [
    { name: "title", label: "Title", fieldType: "text" },
    { name: "estimate", label: "Estimate", fieldType: "number" },
    { name: "done", label: "Done", fieldType: "checkbox" },
    { name: "due", label: "Due", fieldType: "date" },
    { name: "old", label: "Old", fieldType: "text" },
    { name: "before", label: "Before", fieldType: "text" },
  ],
} as const;

const page = { index: 0, size: 10 };

const distinct = (paths: unknown) =>
  z
    .array(z.array(z.union([z.string(), z.number()])))
    .parse(paths)
    .filter((path, index, all) => all.findIndex((p) => p.join() === path.join()) === index);

const rejected: [string, unknown, (string | number)[][]][] = [
  ["not an object", 42, [[]]],
  ["no page", {}, [["page"]]],
  ["an unknown key", { page, limit: 1 }, [[]]],
  [
    "an unknown Field Name",
    { filter: [{ field: "titel", op: "eq", value: "a" }], page },
    [["filter", 0, "field"]],
  ],
  [
    "the engine Column version",
    { filter: [{ field: "version", op: "eq", value: 1 }], page },
    [["filter", 0, "field"]],
  ],
  [
    "a deleted Field",
    { filter: [{ field: "old", op: "isEmpty" }], page },
    [["filter", 0, "field"]],
  ],
  [
    "the old Name of a renamed Field",
    { filter: [{ field: "before", op: "isEmpty" }], page },
    [["filter", 0, "field"]],
  ],
  [
    "an operator the Field type lacks",
    { filter: [{ field: "estimate", op: "contains", value: "1" }], page },
    [["filter", 0, "op"]],
  ],
  [
    "a later bad operator",
    {
      filter: [
        { field: "title", op: "isEmpty" },
        { field: "title", op: "lt", value: "a" },
      ],
      page,
    },
    [["filter", 1, "op"]],
  ],
  [
    "text for a number",
    { filter: [{ field: "estimate", op: "eq", value: "1" }], page },
    [["filter", 0, "value"]],
  ],
  [
    "an infinite number",
    { filter: [{ field: "estimate", op: "lt", value: Infinity }], page },
    [["filter", 0, "value"]],
  ],
  [
    "NaN",
    { filter: [{ field: "estimate", op: "gt", value: NaN }], page },
    [["filter", 0, "value"]],
  ],
  [
    "a number for a checkbox",
    { filter: [{ field: "done", op: "eq", value: 1 }], page },
    [["filter", 0, "value"]],
  ],
  [
    "no day",
    { filter: [{ field: "due", op: "before", value: "2026-02-30" }], page },
    [["filter", 0, "value"]],
  ],
  [
    "a Timestamp for a date",
    { filter: [{ field: "due", op: "eq", value: "2026-01-01T00:00:00.000Z" }], page },
    [["filter", 0, "value"]],
  ],
  [
    "a date for a Timestamp",
    { filter: [{ field: "created_at", op: "after", value: "2026-01-01" }], page },
    [["filter", 0, "value"]],
  ],
  [
    "contains with no text",
    { filter: [{ field: "title", op: "contains", value: "" }], page },
    [["filter", 0, "value"]],
  ],
  [
    "a lone surrogate",
    { filter: [{ field: "title", op: "eq", value: "\ud800" }], page },
    [["filter", 0, "value"]],
  ],
  [
    "isEmpty with a Value",
    { filter: [{ field: "title", op: "isEmpty", value: "" }], page },
    [["filter", 0, "value"]],
  ],
  ["a missing Value", { filter: [{ field: "title", op: "eq" }], page }, [["filter", 0, "value"]]],
  [
    "an unknown key in a condition",
    { filter: [{ field: "title", op: "isEmpty", not: true }], page },
    [["filter", 0]],
  ],
  [
    "an id that is no RecordId",
    { filter: [{ field: "id", op: "in", value: [0] }], page },
    [["filter", 0, "value", 0]],
  ],
  [
    "ids not in a list",
    { filter: [{ field: "id", op: "in", value: 1 }], page },
    [["filter", 0, "value"]],
  ],
  [
    "a Link includes a value that is no RecordId",
    { filter: [{ field: "parent", op: "includes", value: "1" }], page },
    [["filter", 0, "value"]],
  ],
  [
    "more than 500 ids",
    {
      filter: [{ field: "id", op: "in", value: Array.from({ length: 501 }, (_, i) => i + 1) }],
      page,
    },
    [["filter", 0, "value"]],
  ],
  ["a Link in sort", { sort: [{ field: "parent" }], page }, [["sort", 0, "field"]]],
  ["an unknown sort Field", { sort: [{ field: "titel" }], page }, [["sort", 0, "field"]]],
  [
    "a Field sorted twice",
    { sort: [{ field: "title" }, { field: "done" }, { field: "title", desc: true }], page },
    [["sort", 2, "field"]],
  ],
  ["desc not a boolean", { sort: [{ field: "title", desc: "yes" }], page }, [["sort", 0, "desc"]]],
  ["a negative page index", { page: { index: -1, size: 10 } }, [["page", "index"]]],
  ["a fractional page index", { page: { index: 0.5, size: 10 } }, [["page", "index"]]],
  ["an empty page", { page: { index: 0, size: 0 } }, [["page", "size"]]],
  ["a page over 500", { page: { index: 0, size: 501 } }, [["page", "size"]]],
  ["a negative Revision", { page, expectedRevision: -1 }, [["expectedRevision"]]],
];

describe("an invalid Query is rejected and the Document is unchanged", () => {
  const withTasks = async (
    run: (query: (input: unknown) => Promise<unknown>, doc: Document) => Promise<void>,
  ) => {
    const doc = await openDocument(":memory:", { clock: testClock });
    try {
      const { result } = await doc.apply(tasksTable);
      const [, , , , old, before] = result.fieldIds;
      if (old === undefined || before === undefined) throw new Error("tasks has six Fields");
      await doc.apply({ type: "deleteField", fieldId: old });
      await doc.apply({ type: "renameField", fieldId: before, name: "after" });
      await doc.apply({
        type: "addField",
        tableId: result.tableId,
        name: "parent",
        label: "Parent",
        fieldType: "link",
        targetTableId: result.tableId,
      });
      const tasks = await doc.table(result.tableId);
      await tasks.apply({ type: "createRecord", values: { title: "a", estimate: 1 } });
      await run((input) => untypedQuery(tasks).query(input), doc);
    } finally {
      await doc.close();
    }
  };

  test.each(rejected)("%s is a ZodError at its path", async (_, input, paths) => {
    await withTasks(async (query, doc) => {
      const before = await doc.schema();
      const error = await rejectionOf(() => query(input));
      expect(error).toBeInstanceOf(ZodError);
      expect(distinct(issuePaths(error))).toEqual(paths);
      expect(await doc.schema()).toEqual(before);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("a stale expectedRevision is a ConflictError, checked before the Field Names", async () => {
    await withTasks(async (query, doc) => {
      const { revision } = await doc.schema();
      for (const input of [
        { page, expectedRevision: revision - 1 },
        { page, expectedRevision: revision + 1 },
        { filter: [{ field: "before", op: "isEmpty" }], page, expectedRevision: revision - 1 },
      ]) {
        const error = await rejectionOf(() => query(input));
        expect(error).toBeInstanceOf(ConflictError);
        expect(error instanceof ConflictError && error.conflict).toEqual({
          reason: "revision",
          revision,
        });
      }
      expect(await query({ page, expectedRevision: revision })).toMatchObject({ rowCount: 1 });
      expect((await doc.schema()).revision).toBe(revision);
    });
  });
});

describe("the model compares text by code point", () => {
  test("an astral character sorts after every character of the Basic Multilingual Plane", () => {
    expect(compareCodePoints("\u{1f600}", lastOfPlane)).toBeGreaterThan(0);
    expect("\u{1f600}" < lastOfPlane).toBe(true);
  });
});
