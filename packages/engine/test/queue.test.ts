import { describe, expect, test } from "bun:test";

import { type Document, openDocument, type Table } from "@tablecore/engine";
import { recordId, seq, tableId, timestamp } from "@tablecore/schema";
import fc from "fast-check";

import { testClock, untyped, untypedPrune, withTempFile } from "./support.ts";

const deep = process.env["TABLECORE_DEEP_TESTS"] === "1";

const notes = {
  type: "createTable",
  name: "notes",
  label: "Notes",
  fields: [
    { name: "title", label: "Title", fieldType: "text" },
    { name: "done", label: "Done", fieldType: "checkbox" },
  ],
} as const;

type Opened = { doc: Document; table: Table<typeof notes.fields> };

const open = async (path = ":memory:"): Promise<Opened> => {
  const doc = await openDocument(path, { clock: testClock });
  const { result } = await doc.apply(notes);
  return { doc, table: await doc.table(result.tableId) };
};

const id = fc.integer({ min: 1, max: 6 });

const title = fc.oneof(fc.string({ maxLength: 4 }), fc.constant(null), fc.constant(7));

const recordOperation = fc.oneof(
  fc.record({ type: fc.constant("createRecord"), values: fc.record({ title }) }),
  fc.record({
    type: fc.constant("updateRecord"),
    recordId: id,
    expectedVersion: fc.integer({ min: 1, max: 12 }),
    values: fc.record({ title, done: fc.boolean() }, { requiredKeys: [] }),
  }),
);

const schemaOperation = fc.oneof(
  fc.record({
    type: fc.constant("createTable"),
    name: fc.constantFrom("tags", "people", "notes"),
    label: fc.constant("Label"),
    fields: fc.constant([]),
  }),
  fc.record({
    type: fc.constant("addField"),
    tableId: id,
    name: fc.constantFrom("due", "title", "9bad"),
    label: fc.constant("Label"),
    fieldType: fc.constantFrom("date", "number"),
  }),
  fc.record({ type: fc.constant("renameField"), fieldId: id, label: fc.constant("Renamed") }),
  fc.record({ type: fc.constant("deleteField"), fieldId: id }),
  fc.record({ type: fc.constant("deleteTable"), tableId: id }),
);

const call = fc.oneof(
  fc.record({ kind: fc.constant("schemaOperation"), op: schemaOperation }),
  fc.record({
    kind: fc.constant("schemaBatch"),
    ops: fc.array(schemaOperation, { minLength: 1, maxLength: 3 }),
  }),
  fc.record({ kind: fc.constant("recordOperation"), op: recordOperation }),
  fc.record({
    kind: fc.constant("recordBatch"),
    ops: fc.array(recordOperation, { minLength: 1, maxLength: 3 }),
  }),
  fc.record({ kind: fc.constant("undo"), seq: fc.integer({ min: 1, max: 12 }) }),
  fc.record({ kind: fc.constant("read"), recordId: id }),
  fc.record({ kind: fc.constant("recordSchema") }),
  fc.record({ kind: fc.constant("table"), tableId: id }),
  fc.record({ kind: fc.constant("schema") }),
  fc.record({ kind: fc.constant("prune"), keepLast: fc.integer({ min: -1, max: 4 }) }),
  fc.record({ kind: fc.constant("checkInvariants") }),
);

type Call = typeof call extends fc.Arbitrary<infer C> ? C : never;

const start = ({ doc, table }: Opened, c: Call): Promise<unknown> => {
  switch (c.kind) {
    case "schemaOperation":
      return untyped(doc).apply(c.op);
    case "schemaBatch":
      return untyped(doc).apply({ type: "batch", operations: c.ops });
    case "recordOperation":
      return untyped(table).apply(c.op);
    case "recordBatch":
      return untyped(table).apply({ type: "batch", operations: c.ops });
    case "undo":
      return untyped(doc).apply({ type: "undo", seq: c.seq });
    case "read":
      return table.read(recordId.parse(c.recordId));
    case "recordSchema":
      return table.recordSchema().then((schema) => Object.keys(schema.shape));
    case "table":
      return doc.table(tableId.parse(c.tableId)).then(() => "opened");
    case "schema":
      return doc.schema();
    case "prune":
      return untypedPrune(doc).prune({ keepLast: c.keepLast });
    case "checkInvariants":
      return doc.checkInvariants();
  }
};

const outcomeOf = (promise: Promise<unknown>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({
      error: error instanceof Error ? { name: error.name, message: error.message } : error,
    }),
  );

const stateOf = async ({ doc, table }: Opened) => ({
  schema: await doc.schema(),
  records: await Promise.all(
    [1, 2, 3, 4, 5, 6].map((n) => outcomeOf(table.read(recordId.parse(n)))),
  ),
  violations: await doc.checkInvariants(),
});

describe("Operations of one Document run one at a time, in the order they were called", () => {
  test("calls started at once settle exactly like the same calls awaited one by one", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(call, { minLength: 1, maxLength: 20 }), async (calls) => {
        const concurrent = await open();
        const oneByOne = await open();
        try {
          const together = await Promise.all(calls.map((c) => outcomeOf(start(concurrent, c))));
          const inTurn: unknown[] = [];
          for (const c of calls) inTurn.push(await outcomeOf(start(oneByOne, c)));

          expect(together).toEqual<unknown>(inTurn);
          const state = await stateOf(concurrent);
          expect(state).toEqual(await stateOf(oneByOne));
          expect(state.violations).toEqual([]);
        } finally {
          await concurrent.doc.close();
          await oneByOne.doc.close();
        }
      }),
      { numRuns: deep ? 300 : 60 },
    );
  });
});

describe("close", () => {
  test("finishes the calls made before it and rejects every call made after it", async () => {
    await withTempFile(async (path) => {
      const { doc, table } = await open(path);
      const created = table.apply({ type: "createRecord", values: { title: "kept" } });
      const added = doc.apply({
        type: "addField",
        tableId: tableId.parse(1),
        name: "due",
        label: "Due",
        fieldType: "date",
      });
      const read = created.then(({ result }) => result.recordId);
      const schema = doc.schema();
      const closed = doc.close();

      const after = [
        doc.schema(),
        doc.apply({ type: "undo", seq: seq.parse(1) }),
        table.read(recordId.parse(1)),
        table.apply({ type: "createRecord", values: {} }),
        doc.table(tableId.parse(1)),
        doc.prune({ keepLast: 1 }),
        doc.checkInvariants(),
        doc.close(),
      ].map(outcomeOf);

      await closed;
      expect((await created).result.recordId).toBe(recordId.parse(1));
      expect((await added).result.fieldId).toBeDefined();
      expect(await read).toBe(recordId.parse(1));
      expect((await schema).tables[0]?.fields.map((field) => field.name)).toEqual<unknown>([
        "title",
        "done",
        "due",
      ]);
      expect(await Promise.all(after)).toEqual(
        after.map(() => ({ error: { name: "ClosedError", message: "The Document is closed" } })),
      );

      const reopened = await openDocument(path, { clock: testClock });
      try {
        const reopenedTable = await reopened.table(tableId.parse(1));
        expect(await reopenedTable.read(recordId.parse(1))).toMatchObject({
          title: "kept",
          due: null,
        });
        expect(await reopened.checkInvariants()).toEqual([]);
      } finally {
        await reopened.close();
      }
    });
  });
});

describe("the clock", () => {
  test("is read when an Operation runs, not when it was called", async () => {
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const doc = await openDocument(":memory:", { clock: () => now });
    try {
      const { result } = await doc.apply(notes);
      const table = await doc.table(result.tableId);
      const first = table.apply({ type: "createRecord", values: { title: "first" } });
      const queued = table.apply({ type: "createRecord", values: { title: "queued" } });
      now = Date.parse("2026-01-02T00:00:00.000Z");

      await first;
      const record = await table.read((await queued).result.recordId);
      expect(record.created_at).toBe(timestamp.parse("2026-01-02T00:00:00.000Z"));
      expect(await doc.checkInvariants()).toEqual([]);
    } finally {
      await doc.close();
    }
  });
});
