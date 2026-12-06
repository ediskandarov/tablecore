import { describe, expect, test } from "bun:test";

import { type Document, openDocument, type Table, UnknownIdError } from "@tablecore/engine";
import { type CreateTableResult, recordId, type Seq, seq } from "@tablecore/schema";
import fc from "fast-check";
import { z, ZodError } from "zod";

import { notesTable, untyped, versionAt } from "./support.ts";

const unknownId = 999;

const resultOf = (applied: unknown) => z.object({ result: z.unknown() }).parse(applied).result;

const pathOf = (error: unknown) => {
  if (error instanceof ZodError) return error.issues.map((issue) => issue.path);
  if (error instanceof UnknownIdError) return [error.path];
  throw error;
};

const attempt = (work: () => unknown) => {
  try {
    return { result: work() };
  } catch (error) {
    return { error };
  }
};

type OneByOne = { index: number; error: unknown } | { results: unknown[] };

const applyOneByOne = (
  target: { apply(op: unknown): unknown },
  operations: unknown[],
  prepare: (op: unknown) => unknown = (op) => op,
): OneByOne => {
  const results: unknown[] = [];
  for (const [index, op] of operations.entries()) {
    const outcome = attempt(() => target.apply(prepare(op)));
    if ("error" in outcome) return { index, error: outcome.error };
    results.push(outcome.result);
  }
  return { results };
};

const expectSameRejection = (batch: unknown, oneByOne: { index: number; error: unknown }) => {
  expect(batch instanceof ZodError).toBe(oneByOne.error instanceof ZodError);
  expect(batch instanceof UnknownIdError).toBe(oneByOne.error instanceof UnknownIdError);
  expect(pathOf(batch)).toEqual(
    pathOf(oneByOne.error).map((path) => ["operations", oneByOne.index, ...path]),
  );
};

const withNotesDocument = (
  run: (doc: Document, created: CreateTableResult<typeof notesTable.fields>) => void,
) => {
  const doc = openDocument(":memory:");
  try {
    const { result } = doc.apply(notesTable);
    run(doc, result);
  } finally {
    doc.close();
  }
};

const name = fc.constantFrom("notes", "tasks", "title", "body", "due", "Not a Name");

const schemaOperation = (tableId: number, fieldIds: number[]) => {
  const table = fc.constantFrom(tableId, unknownId);
  const field = fc.constantFrom(...fieldIds, unknownId);
  return fc.oneof(
    name.map((name) => ({ type: "createTable", name, label: "Label", fields: [] })),
    fc.record({ tableId: table, name }).map((op) => ({
      type: "addField",
      ...op,
      label: "Label",
      fieldType: "text",
    })),
    fc.record({ tableId: table, name }).map((op) => ({ type: "renameTable", ...op })),
    fc.record({ fieldId: field, name }).map((op) => ({ type: "renameField", ...op })),
    table.map((tableId) => ({ type: "deleteTable", tableId })),
    field.map((fieldId) => ({ type: "deleteField", fieldId })),
  );
};

describe("schema batch", () => {
  test("applies like its Operations one by one, or rejects as the first failing one and changes nothing", () => {
    fc.assert(
      fc.property(
        fc.array(schemaOperation(1, [1, 2]), { minLength: 1, maxLength: 6 }),
        (operations) => {
          withNotesDocument((batchDoc, ids) => {
            expect(ids).toEqual<unknown>({ tableId: 1, fieldIds: [1, 2] });
            withNotesDocument((oneByOneDoc) => {
              const before = batchDoc.schema();
              const batch = attempt(() => untyped(batchDoc).apply({ type: "batch", operations }));
              const oneByOne = applyOneByOne(untyped(oneByOneDoc), operations);

              if ("error" in oneByOne) {
                expect("error" in batch).toBe(true);
                if ("error" in batch) expectSameRejection(batch.error, oneByOne);
                expect(batchDoc.schema()).toEqual(before);
              } else {
                expect("result" in batch && resultOf(batch.result)).toEqual(
                  oneByOne.results.map((r) => resultOf(r)),
                );
                expect(batchDoc.schema().tables).toEqual(oneByOneDoc.schema().tables);
                expect<number>(batchDoc.schema().revision).toBe(before.revision + 1);
                expect<number>(oneByOneDoc.schema().revision).toBe(
                  before.revision + operations.length,
                );
              }
              expect(batchDoc.checkInvariants()).toEqual([]);
            });
          });
        },
      ),
    );
  });

  test("an empty batch and a batch inside a batch are rejected", () => {
    withNotesDocument((doc) => {
      const before = doc.schema();
      expect(
        pathOf(attempt(() => untyped(doc).apply({ type: "batch", operations: [] })).error),
      ).toEqual([["operations"]]);
      const nested = { type: "batch", operations: [{ type: "deleteTable", tableId: 1 }] };
      expect(
        attempt(() => untyped(doc).apply({ type: "batch", operations: [nested] })).error,
      ).toBeInstanceOf(ZodError);
      expect(doc.schema()).toEqual(before);
    });
  });
});

const value = fc.oneof(fc.string(), fc.constant(null), fc.integer(), fc.constant("\ud800"));

const versionOf = (table: Table<typeof notesTable.fields>, id: number) => {
  try {
    return table.read(recordId.parse(id)).version;
  } catch (error) {
    if (error instanceof UnknownIdError) return versionAt(1);
    throw error;
  }
};

const updateRecord = z.looseObject({ type: z.literal("updateRecord"), recordId: z.number() });

const stating = (expectedVersion: (id: number) => Seq) => (op: unknown) => {
  const update = updateRecord.safeParse(op);
  return update.success
    ? { ...update.data, expectedVersion: expectedVersion(update.data.recordId) }
    : op;
};

const withoutVersion = (value: unknown) => {
  if (typeof value !== "object" || value === null) return value;
  const { version: _, ...rest } = z.record(z.string(), z.unknown()).parse(value);
  return rest;
};

const recordOperation = (recordIds: number[]) =>
  fc.oneof(
    value.map((title) => ({ type: "createRecord", values: { title } })),
    fc
      .record({ recordId: fc.constantFrom(...recordIds, unknownId), title: value })
      .map(({ recordId, title }) => ({ type: "updateRecord", recordId, values: { title } })),
  );

const withRecords = (
  run: (doc: Document, table: Table<typeof notesTable.fields>, recordIds: number[]) => void,
) =>
  withNotesDocument((doc, { tableId }) => {
    const table = doc.table(tableId);
    const recordIds = ["a", "b"].map(
      (title) => table.apply({ type: "createRecord", values: { title } }).result.recordId,
    );
    run(doc, table, recordIds);
  });

describe("Record batch", () => {
  test("applies like its Operations one by one, or rejects as the first failing one and changes nothing", () => {
    fc.assert(
      fc.property(
        fc.array(recordOperation([1, 2]), { minLength: 1, maxLength: 6 }),
        (operations) => {
          withRecords((batchDoc, batchTable, recordIds) => {
            expect(recordIds).toEqual([1, 2]);
            withRecords((oneByOneDoc, oneByOneTable) => {
              const known = recordIds.map((id) => recordId.parse(id));
              const before = known.map((id) => batchTable.read(id));
              const versionsBefore = stating((id) => versionOf(batchTable, id));
              const batch = attempt(() =>
                untyped(batchTable).apply({
                  type: "batch",
                  operations: operations.map(versionsBefore),
                }),
              );
              const oneByOne = applyOneByOne(
                untyped(oneByOneTable),
                operations,
                stating((id) => versionOf(oneByOneTable, id)),
              );

              if ("error" in oneByOne) {
                expect("error" in batch).toBe(true);
                if ("error" in batch) expectSameRejection(batch.error, oneByOne);
                expect(known.map((id) => batchTable.read(id))).toEqual(before);
                const next = batchTable.apply({ type: "createRecord", values: {} }).result.recordId;
                expect(next).toBe(recordId.parse(3));
              } else {
                const applied = z.object({ seq, result: z.array(z.unknown()) }).parse(batch.result);
                const results = oneByOne.results.map((r) => resultOf(r));
                expect(applied.result.map(withoutVersion)).toEqual(results.map(withoutVersion));
                const created = results.flatMap((r) =>
                  typeof r === "object" && r !== null && "recordId" in r
                    ? [recordId.parse(r.recordId)]
                    : [],
                );
                const changed = new Set([
                  ...created,
                  ...operations.flatMap((op) => {
                    const update = z.object({ recordId }).safeParse(op);
                    return update.success ? [update.data.recordId] : [];
                  }),
                ]);
                for (const id of [...known, ...created]) {
                  const read = batchTable.read(id);
                  expect(withoutVersion(read)).toEqual(withoutVersion(oneByOneTable.read(id)));
                  expect(read.version).toBe(
                    changed.has(id) ? versionAt(applied.seq) : versionOf(oneByOneTable, id),
                  );
                }
              }
              expect(batchDoc.checkInvariants()).toEqual([]);
              expect(oneByOneDoc.checkInvariants()).toEqual([]);
            });
          });
        },
      ),
    );
  });
});

const validTableName = fc.stringMatching(/^[a-z][a-z0-9_]{0,10}$/).filter((n) => n !== "notes");

const invalidSchemaOperation = fc.constantFrom(
  { type: "createTable", name: "Not a Name", label: "Label", fields: [] },
  { type: "deleteTable", tableId: unknownId },
  { type: "createTable", name: "notes", label: "Taken", fields: [] },
);

describe("a batch with one invalid Operation after valid ones", () => {
  test("a schema batch changes neither the schema nor any Record", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(validTableName, { minLength: 1, maxLength: 4 }),
        fc.nat(),
        invalidSchemaOperation,
        (names, at, invalid) => {
          withRecords((doc, table, recordIds) => {
            const known = recordIds.map((id) => recordId.parse(id));
            const before = { schema: doc.schema(), records: known.map((id) => table.read(id)) };
            const valid = [
              ...names.map((name) => ({ type: "createTable", name, label: "Label", fields: [] })),
              { type: "deleteField", fieldId: 2 },
              { type: "renameField", fieldId: 1, label: "Heading" },
            ];
            const index = at % (valid.length + 1);
            const operations = [...valid.slice(0, index), invalid, ...valid.slice(index)];

            const { error } = attempt(() => untyped(doc).apply({ type: "batch", operations }));

            expect(
              pathOf(error).every((path) => path[0] === "operations" && path[1] === index),
            ).toBe(true);
            expect({ schema: doc.schema(), records: known.map((id) => table.read(id)) }).toEqual(
              before,
            );
            expect(doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("a Record batch creates and changes no Record", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.string().filter((t) => t.isWellFormed()),
          { minLength: 1, maxLength: 5 },
        ),
        fc.nat(),
        fc.constantFrom(
          { type: "createRecord", values: { title: 1 } },
          { type: "updateRecord", recordId: unknownId, expectedVersion: 1, values: {} },
          { type: "createRecord", values: { subtitle: "x" } },
        ),
        (titles, at, invalid) => {
          withRecords((doc, table, recordIds) => {
            const known = recordIds.map((id) => recordId.parse(id));
            const before = known.map((id) => table.read(id));
            const valid = [
              ...titles.map((title) => ({ type: "createRecord", values: { title } })),
              {
                type: "updateRecord",
                recordId: 1,
                expectedVersion: table.read(recordId.parse(1)).version,
                values: { title: "changed" },
              },
            ];
            const index = at % (valid.length + 1);
            const operations = [...valid.slice(0, index), invalid, ...valid.slice(index)];

            const { error } = attempt(() => untyped(table).apply({ type: "batch", operations }));

            expect(
              pathOf(error).every((path) => path[0] === "operations" && path[1] === index),
            ).toBe(true);
            expect(known.map((id) => table.read(id))).toEqual(before);
            expect(table.apply({ type: "createRecord", values: {} }).result.recordId).toBe(
              recordId.parse(3),
            );
            expect(doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });
});
