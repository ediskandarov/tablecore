import { describe, expect, test } from "bun:test";

import {
  ConflictError,
  type Document,
  NameTakenError,
  openDocument,
  type Table,
  UnknownIdError,
} from "@tablecore/engine";
import {
  type CreateTableInput,
  type CreateTableResult,
  recordId,
  type Seq,
  seq,
  type TableId,
} from "@tablecore/schema";
import fc from "fast-check";
import { z, ZodError } from "zod";

import {
  notesTable,
  rejectionOf,
  sequentially,
  tableNameTaken,
  takenOf,
  testClock,
  untyped,
  versionAt,
  wellFormedText,
} from "./support.ts";

const unknownId = 999;

const resultOf = (applied: unknown) => z.object({ result: z.unknown() }).parse(applied).result;

const pathOf = (error: unknown) => {
  if (error instanceof ZodError) return error.issues.map((issue) => issue.path);
  if (error instanceof UnknownIdError || error instanceof NameTakenError) return [error.path];
  throw error;
};

const attempt = async (work: () => Promise<unknown>) => {
  try {
    return { result: await work() };
  } catch (error) {
    return { error };
  }
};

type OneByOne = { index: number; error: unknown } | { results: unknown[] };

const applyOneByOne = async (
  target: { apply(op: unknown): Promise<unknown> },
  operations: unknown[],
  prepare: (op: unknown) => unknown = (op) => op,
): Promise<OneByOne> => {
  const results: unknown[] = [];
  for (const [index, op] of operations.entries()) {
    const prepared = await prepare(op);
    const outcome = await attempt(() => target.apply(prepared));
    if ("error" in outcome) return { index, error: outcome.error };
    results.push(outcome.result);
  }
  return { results };
};

const expectSameRejection = (batch: unknown, oneByOne: { index: number; error: unknown }) => {
  expect(batch instanceof ZodError).toBe(oneByOne.error instanceof ZodError);
  expect(batch instanceof UnknownIdError).toBe(oneByOne.error instanceof UnknownIdError);
  expect(batch instanceof NameTakenError).toBe(oneByOne.error instanceof NameTakenError);
  if (batch instanceof NameTakenError && oneByOne.error instanceof NameTakenError) {
    const { kind, taken, tableId } = oneByOne.error;
    expect(batch).toMatchObject({ kind, taken, tableId });
  }
  expect(pathOf(batch)).toEqual(
    pathOf(oneByOne.error).map((path) => ["operations", oneByOne.index, ...path]),
  );
};

const withNotesDocument = async (
  run: (
    doc: Document,
    created: CreateTableResult<typeof notesTable.fields>,
  ) => Promise<void> | void,
) => {
  const doc = await openDocument(":memory:", { clock: testClock });
  try {
    const { result } = await doc.apply(notesTable);
    await run(doc, result);
  } finally {
    await doc.close();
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
  test("applies like its Operations one by one, or rejects as the first failing one and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(schemaOperation(1, [1, 2]), { minLength: 1, maxLength: 6 }),
        async (operations) => {
          await withNotesDocument(async (batchDoc, ids) => {
            expect(ids).toEqual<unknown>({ tableId: 1, fieldIds: [1, 2] });
            await withNotesDocument(async (oneByOneDoc) => {
              const before = await batchDoc.schema();
              const batch = await attempt(() =>
                untyped(batchDoc).apply({ type: "batch", operations }),
              );
              const oneByOne = await applyOneByOne(untyped(oneByOneDoc), operations);

              if ("error" in oneByOne) {
                expect("error" in batch).toBe(true);
                if ("error" in batch) expectSameRejection(batch.error, oneByOne);
                expect(await batchDoc.schema()).toEqual(before);
              } else {
                expect("result" in batch && resultOf(batch.result)).toEqual(
                  oneByOne.results.map((r) => resultOf(r)),
                );
                expect((await batchDoc.schema()).tables).toEqual(
                  (await oneByOneDoc.schema()).tables,
                );
                expect<number>((await batchDoc.schema()).revision).toBe(before.revision + 1);
                expect<number>((await oneByOneDoc.schema()).revision).toBe(
                  before.revision + operations.length,
                );
              }
              expect(await batchDoc.checkInvariants()).toEqual([]);
            });
          });
        },
      ),
    );
  });

  test("an empty batch and a batch inside a batch are rejected", async () => {
    await withNotesDocument(async (doc) => {
      const before = await doc.schema();
      expect(
        pathOf((await attempt(() => untyped(doc).apply({ type: "batch", operations: [] }))).error),
      ).toEqual([["operations"]]);
      const nested = { type: "batch", operations: [{ type: "deleteTable", tableId: 1 }] };
      expect(
        (await attempt(() => untyped(doc).apply({ type: "batch", operations: [nested] }))).error,
      ).toBeInstanceOf(ZodError);
      expect(await doc.schema()).toEqual(before);
    });
  });

  test("a Name an earlier Operation of the batch took is refused with a NameTakenError at its Operation, and changes nothing", async () => {
    await withNotesDocument(async (doc) => {
      const before = await doc.schema();
      const tags = { type: "createTable", name: "tags", label: "Tags", fields: [] } as const;

      expect(
        takenOf(
          await rejectionOf(() =>
            doc.apply({ type: "batch", operations: [tags, { ...tags, label: "Again" }] }),
          ),
        ),
      ).toEqual(tableNameTaken("tags", ["operations", 1, "name"]));
      expect(await doc.schema()).toEqual(before);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });
});

const value = fc.oneof(fc.string(), fc.constant(null), fc.integer(), fc.constant("\ud800"));

const versionOf = async (table: Table<typeof notesTable.fields>, id: number) => {
  try {
    return (await table.read(recordId.parse(id))).version;
  } catch (error) {
    if (error instanceof UnknownIdError) return versionAt(1);
    throw error;
  }
};

const updateRecord = z.looseObject({ type: z.literal("updateRecord"), recordId: z.number() });

const stating = (expectedVersion: (id: number) => Promise<Seq>) => async (op: unknown) => {
  const update = updateRecord.safeParse(op);
  return update.success
    ? { ...update.data, expectedVersion: await expectedVersion(update.data.recordId) }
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
  run: (
    doc: Document,
    table: Table<typeof notesTable.fields>,
    recordIds: number[],
  ) => Promise<void> | void,
) =>
  withNotesDocument(async (doc, { tableId }) => {
    const table = await doc.table(tableId);
    const recordIds = await sequentially(
      ["a", "b"],
      async (title) =>
        (await table.apply({ type: "createRecord", values: { title } })).result.recordId,
    );
    await run(doc, table, recordIds);
  });

describe("Record batch", () => {
  test("applies like its Operations one by one, or rejects as the first failing one and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(recordOperation([1, 2]), { minLength: 1, maxLength: 6 }),
        async (operations) => {
          await withRecords(async (batchDoc, batchTable, recordIds) => {
            expect(recordIds).toEqual([1, 2]);
            await withRecords(async (oneByOneDoc, oneByOneTable) => {
              const known = recordIds.map((id) => recordId.parse(id));
              const before = await sequentially(known, (id) => batchTable.read(id));
              const stated = await sequentially(
                operations,
                stating((id) => versionOf(batchTable, id)),
              );
              const batch = await attempt(() =>
                untyped(batchTable).apply({ type: "batch", operations: stated }),
              );
              const oneByOne = await applyOneByOne(
                untyped(oneByOneTable),
                operations,
                stating((id) => versionOf(oneByOneTable, id)),
              );

              if ("error" in oneByOne) {
                expect("error" in batch).toBe(true);
                if ("error" in batch) expectSameRejection(batch.error, oneByOne);
                expect(await sequentially(known, (id) => batchTable.read(id))).toEqual(before);
                const next = (await batchTable.apply({ type: "createRecord", values: {} })).result
                  .recordId;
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
                  const read = await batchTable.read(id);
                  expect(withoutVersion(read)).toEqual(
                    withoutVersion(await oneByOneTable.read(id)),
                  );
                  expect(read.version).toBe(
                    changed.has(id) ? versionAt(applied.seq) : await versionOf(oneByOneTable, id),
                  );
                }
              }
              expect(await batchDoc.checkInvariants()).toEqual([]);
              expect(await oneByOneDoc.checkInvariants()).toEqual([]);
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
  test("a schema batch changes neither the schema nor any Record", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(validTableName, { minLength: 1, maxLength: 4 }),
        fc.nat(),
        invalidSchemaOperation,
        async (names, at, invalid) => {
          await withRecords(async (doc, table, recordIds) => {
            const known = recordIds.map((id) => recordId.parse(id));
            const before = {
              schema: await doc.schema(),
              records: await sequentially(known, (id) => table.read(id)),
            };
            const valid = [
              ...names.map((name) => ({ type: "createTable", name, label: "Label", fields: [] })),
              { type: "deleteField", fieldId: 2 },
              { type: "renameField", fieldId: 1, label: "Heading" },
            ];
            const index = at % (valid.length + 1);
            const operations = [...valid.slice(0, index), invalid, ...valid.slice(index)];

            const { error } = await attempt(() =>
              untyped(doc).apply({ type: "batch", operations }),
            );

            expect(
              pathOf(error).every((path) => path[0] === "operations" && path[1] === index),
            ).toBe(true);
            expect({
              schema: await doc.schema(),
              records: await sequentially(known, (id) => table.read(id)),
            }).toEqual(before);
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("a Record batch creates and changes no Record", async () => {
    await fc.assert(
      fc.asyncProperty(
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
        async (titles, at, invalid) => {
          await withRecords(async (doc, table, recordIds) => {
            const known = recordIds.map((id) => recordId.parse(id));
            const before = await sequentially(known, (id) => table.read(id));
            const valid = [
              ...titles.map((title) => ({ type: "createRecord", values: { title } })),
              {
                type: "updateRecord",
                recordId: 1,
                expectedVersion: (await table.read(recordId.parse(1))).version,
                values: { title: "changed" },
              },
            ];
            const index = at % (valid.length + 1);
            const operations = [...valid.slice(0, index), invalid, ...valid.slice(index)];

            const { error } = await attempt(() =>
              untyped(table).apply({ type: "batch", operations }),
            );

            expect(
              pathOf(error).every((path) => path[0] === "operations" && path[1] === index),
            ).toBe(true);
            expect(await sequentially(known, (id) => table.read(id))).toEqual(before);
            expect((await table.apply({ type: "createRecord", values: {} })).result.recordId).toBe(
              recordId.parse(3),
            );
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });
});

const projectsTable = {
  type: "createTable",
  name: "projects",
  label: "Projects",
  fields: [{ name: "title", label: "Title", fieldType: "text" }],
} as const satisfies CreateTableInput;

const tasksTable = (projects: TableId) =>
  ({
    type: "createTable",
    name: "tasks",
    label: "Tasks",
    fields: [
      { name: "title", label: "Title", fieldType: "text" },
      {
        name: "projects",
        label: "Projects",
        fieldType: "link",
        targetTableId: projects,
      },
    ],
  }) as const satisfies CreateTableInput;

type TasksFields = ReturnType<typeof tasksTable>["fields"];

const projectCount = 3;

const taskCount = 2;

const withLinkedTasks = async (
  run: (doc: Document, tasks: Table<TasksFields>) => Promise<void> | void,
) => {
  const doc = await openDocument(":memory:", { clock: testClock });
  try {
    const projectsId = (await doc.apply(projectsTable)).result.tableId;
    const projects = await doc.table(projectsId);
    for (let i = 0; i < projectCount; i++) {
      await projects.apply({ type: "createRecord", values: { title: `p${i}` } });
    }
    const { tableId } = (await doc.apply(tasksTable(projectsId))).result;
    await doc.apply({
      type: "addField",
      tableId,
      name: "parent",
      label: "Parent",
      fieldType: "link",
      targetTableId: tableId,
    });
    const tasks = await doc.table(tableId);
    for (let i = 0; i < taskCount; i++) {
      await tasks.apply({ type: "createRecord", values: { title: `t${i}` } });
    }
    await run(doc, tasks);
  } finally {
    await doc.close();
  }
};

const ids = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

const linkValue = (targets: number[]) =>
  fc.oneof(
    { arbitrary: fc.uniqueArray(fc.constantFrom(...targets), { maxLength: 3 }), weight: 4 },
    { arbitrary: fc.constant(null), weight: 1 },
    { arbitrary: fc.array(fc.constantFrom(...targets, unknownId), { maxLength: 3 }), weight: 1 },
  );

const linkedValues = fc.record(
  {
    title: fc.oneof({ arbitrary: wellFormedText, weight: 4 }, { arbitrary: value, weight: 1 }),
    projects: linkValue(ids(projectCount)),
    parent: linkValue(ids(taskCount)),
  },
  { requiredKeys: [] },
);

const linkedRecordOperation = fc.oneof(
  linkedValues.map((values) => ({ type: "createRecord", values })),
  fc
    .record({
      recordId: fc.constantFrom(...ids(taskCount), unknownId),
      values: linkedValues,
    })
    .map((op) => ({ type: "updateRecord", ...op })),
);

const linkedVersionOf = async (table: Table<TasksFields>, id: number) => {
  try {
    return (await table.read(recordId.parse(id))).version;
  } catch (error) {
    if (error instanceof UnknownIdError) return versionAt(1);
    throw error;
  }
};

const readAll = async (table: Table<TasksFields>, count: number) =>
  sequentially(ids(count), async (id) => withoutVersion(await table.read(recordId.parse(id))));

describe("Record batch with Links", () => {
  test("applies like its Operations one by one, or rejects as the first failing one and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(linkedRecordOperation, { minLength: 1, maxLength: 6 }),
        async (operations) => {
          await withLinkedTasks(async (batchDoc, batchTable) => {
            await withLinkedTasks(async (oneByOneDoc, oneByOneTable) => {
              const before = await sequentially(ids(taskCount), (id) =>
                batchTable.read(recordId.parse(id)),
              );
              const stated = await sequentially(
                operations,
                stating((id) => linkedVersionOf(batchTable, id)),
              );
              const batch = await attempt(() =>
                untyped(batchTable).apply({ type: "batch", operations: stated }),
              );
              const oneByOne = await applyOneByOne(
                untyped(oneByOneTable),
                operations,
                stating((id) => linkedVersionOf(oneByOneTable, id)),
              );

              if ("error" in oneByOne) {
                expect("error" in batch).toBe(true);
                if ("error" in batch) expectSameRejection(batch.error, oneByOne);
                expect(
                  await sequentially(ids(taskCount), (id) => batchTable.read(recordId.parse(id))),
                ).toEqual(before);
                const next = (
                  await batchTable.apply({
                    type: "createRecord",
                    values: {},
                  })
                ).result.recordId;
                expect(next).toBe(recordId.parse(taskCount + 1));
              } else {
                const applied = z.object({ seq, result: z.array(z.unknown()) }).parse(batch.result);
                const results = oneByOne.results.map((r) => resultOf(r));
                expect(applied.result.map(withoutVersion)).toEqual(results.map(withoutVersion));
                const count =
                  taskCount +
                  results.filter((r) => z.object({ recordId }).safeParse(r).success).length;
                expect(await readAll(batchTable, count)).toEqual(
                  await readAll(oneByOneTable, count),
                );
              }
              expect(await batchDoc.checkInvariants()).toEqual([]);
              expect(await oneByOneDoc.checkInvariants()).toEqual([]);
            });
          });
        },
      ),
    );
  });

  test("a Link to a Record created earlier in the same batch is rejected with an UnknownIdError at its position, and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.nat(),
        fc.array(fc.constantFrom(...ids(taskCount)), { maxLength: 2 }),
        fc.nat(),
        fc.boolean(),
        async (created, pick, existing, at, viaUpdate) => {
          await withLinkedTasks(async (doc, tasks) => {
            const before = await readAll(tasks, taskCount);
            const versions = await sequentially(ids(taskCount), (id) => linkedVersionOf(tasks, id));
            const fresh = taskCount + 1 + (pick % created);
            const valid = [...new Set(existing)];
            const index = at % (valid.length + 1);
            const parent = valid.toSpliced(index, 0, fresh);
            const linking = viaUpdate
              ? {
                  type: "updateRecord",
                  recordId: 1,
                  expectedVersion: versions[0],
                  values: { parent },
                }
              : { type: "createRecord", values: { parent } };
            const operations = [
              ...Array.from({ length: created }, (_, i) => ({
                type: "createRecord",
                values: { title: `new${i}`, parent: valid },
              })),
              linking,
            ];

            const { error } = await attempt(() =>
              untyped(tasks).apply({ type: "batch", operations }),
            );

            expect(error).toBeInstanceOf(UnknownIdError);
            expect(error).toMatchObject({
              kind: "record",
              id: fresh,
              path: ["operations", created, "values", "parent", index],
            });
            expect(await readAll(tasks, taskCount)).toEqual(before);
            expect(await sequentially(ids(taskCount), (id) => linkedVersionOf(tasks, id))).toEqual(
              versions,
            );
            expect((await tasks.apply({ type: "createRecord", values: {} })).result.recordId).toBe(
              recordId.parse(taskCount + 1),
            );
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });
});

const expectUnchanged = async (
  doc: Document,
  tasks: Table<TasksFields>,
  before: Awaited<ReturnType<typeof readTasks>>,
) => {
  expect(await readTasks(tasks)).toEqual(before);
  expect((await tasks.apply({ type: "createRecord", values: {} })).result.recordId).toBe(
    recordId.parse(taskCount + 1),
  );
  expect(await doc.checkInvariants()).toEqual([]);
};

const readTasks = (tasks: Table<TasksFields>) =>
  sequentially(ids(taskCount), (id) => tasks.read(recordId.parse(id)));

const firstTask = recordId.parse(1);

const secondTask = recordId.parse(2);

describe("Record batch with deleteRecord", () => {
  test("update then delete of one Record, both stating the Version from before the batch, deletes it, and undo brings it back as before", async () => {
    await withLinkedTasks(async (doc, tasks) => {
      const before = await readTasks(tasks);
      const expectedVersion = (await tasks.read(firstTask)).version;

      const applied = await tasks.apply({
        type: "batch",
        operations: [
          { type: "updateRecord", recordId: firstTask, expectedVersion, values: { title: "x" } },
          { type: "deleteRecord", recordId: firstTask, expectedVersion },
        ],
      });

      expect(applied.result).toEqual([{ version: versionAt(applied.seq) }, {}]);
      expect(await rejectionOf(() => tasks.read(firstTask))).toBeInstanceOf(UnknownIdError);
      expect(await doc.checkInvariants()).toEqual([]);
      await doc.apply({ type: "undo", seq: applied.seq });
      expect(await readTasks(tasks)).toEqual(before);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("create then delete of the created Record is refused with reason version, as an update of it is", async () => {
    await withLinkedTasks(async (doc, tasks) => {
      const before = await readTasks(tasks);
      const created = recordId.parse(taskCount + 1);

      const error = await rejectionOf(() =>
        tasks.apply({
          type: "batch",
          operations: [
            { type: "createRecord", values: {} },
            { type: "deleteRecord", recordId: created, expectedVersion: versionAt(1) },
          ],
        }),
      );

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: { reason: "version", recordId: created },
        path: ["operations", 1],
      });
      await expectUnchanged(doc, tasks, before);
    });
  });

  test("an update, a second delete or a Link naming a Record deleted earlier in the batch is an UnknownIdError at its position", async () => {
    for (const later of ["updateRecord", "deleteRecord", "link"] as const) {
      await withLinkedTasks(async (doc, tasks) => {
        const before = await readTasks(tasks);
        const [first, second] = before.map(({ version }) => version);
        const deleting = { type: "deleteRecord", recordId: firstTask, expectedVersion: first };
        const naming = {
          updateRecord: {
            type: "updateRecord",
            recordId: firstTask,
            expectedVersion: first,
            values: {},
          },
          deleteRecord: deleting,
          link: {
            type: "updateRecord",
            recordId: secondTask,
            expectedVersion: second,
            values: { parent: [firstTask] },
          },
        };

        const error = await rejectionOf(() =>
          untyped(tasks).apply({ type: "batch", operations: [deleting, naming[later]] }),
        );

        expect(error).toBeInstanceOf(UnknownIdError);
        expect(error).toMatchObject({
          kind: "record",
          id: firstTask,
          path: ["operations", 1, ...(later === "link" ? ["values", "parent", 0] : [])],
        });
        await expectUnchanged(doc, tasks, before);
      });
    }
  });

  test("a Link to the Record written earlier in the batch refuses its delete with reason linked", async () => {
    await withLinkedTasks(async (doc, tasks) => {
      const before = await readTasks(tasks);
      const [first, second] = before.map(({ version }) => version);
      const tasksId = (await doc.schema()).tables.find(({ name }) => name === "tasks")?.id;

      const error = await rejectionOf(() =>
        untyped(tasks).apply({
          type: "batch",
          operations: [
            {
              type: "updateRecord",
              recordId: secondTask,
              expectedVersion: second,
              values: { parent: [firstTask] },
            },
            { type: "deleteRecord", recordId: firstTask, expectedVersion: first },
          ],
        }),
      );

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "linked",
          recordId: firstTask,
          touched: [{ kind: "record", tableId: tasksId, recordId: secondTask }],
        },
        path: ["operations", 1],
      });
      await expectUnchanged(doc, tasks, before);
    });
  });
});
