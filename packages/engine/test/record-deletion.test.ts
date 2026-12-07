import { describe, expect, test } from "bun:test";

import {
  ConflictError,
  type Document,
  openDocument,
  type Table,
  UnknownIdError,
} from "@tablecore/engine";
import {
  type CreateTableInput,
  type FieldId,
  type RecordId,
  recordId,
  type Seq,
  type TableId,
  type Touch,
  type ValuesOf,
} from "@tablecore/schema";
import fc from "fast-check";
import { z, ZodError } from "zod";

import {
  acceptedEmail,
  acceptedNumber,
  acceptedUrl,
  realDay,
  rejectionOf,
  sequentially,
  untyped,
  untypedQuery,
  versionAt,
  wellFormedText,
} from "./support.ts";

const projectsTable = {
  type: "createTable",
  name: "projects",
  label: "Projects",
  fields: [
    { name: "title", label: "Title", fieldType: "text" },
    { name: "estimate", label: "Estimate", fieldType: "number" },
    { name: "done", label: "Done", fieldType: "checkbox" },
    { name: "due", label: "Due", fieldType: "date" },
    { name: "site", label: "Site", fieldType: "url" },
    { name: "owner", label: "Owner", fieldType: "email" },
  ],
} as const satisfies CreateTableInput;

type Setup = {
  doc: Document;
  projects: Table;
  tasks: Table;
  projectsId: TableId;
  tasksId: TableId;
  fieldIdOf: (tableId: TableId, name: string) => Promise<FieldId>;
};

const withDocument = async (run: (setup: Setup) => Promise<void> | void) => {
  let now = Date.parse("2026-01-02T03:04:05.678Z");
  const doc = await openDocument(":memory:", { clock: () => (now += 1_000) });
  try {
    const { tableId: projectsId } = (await doc.apply(projectsTable)).result;
    await doc.apply({
      type: "addField",
      tableId: projectsId,
      name: "parents",
      label: "Parents",
      fieldType: "link",
      targetTableId: projectsId,
    });
    await doc.apply({
      type: "createTable",
      name: "tasks",
      label: "Tasks",
      fields: [
        { name: "title", label: "Title", fieldType: "text" },
        { name: "projects", label: "Projects", fieldType: "link", targetTableId: projectsId },
      ],
    });
    const fieldIdOf = async (tableId: TableId, name: string) => {
      const table = (await doc.schema()).tables.find(({ id }) => id === tableId);
      const field = table?.fields.find((field) => field.name === name);
      if (field === undefined) throw new Error(`the Field ${name}`);
      return field.id;
    };
    const [projects, tasks] = (await doc.schema()).tables;
    if (projects === undefined || tasks === undefined) throw new Error("both Tables");
    await run({
      doc,
      projects: await doc.table(projects.id),
      tasks: await doc.table(tasks.id),
      projectsId: projects.id,
      tasksId: tasks.id,
      fieldIdOf,
    });
  } finally {
    await doc.close();
  }
};

const projectValues = fc.record({
  title: fc.option(wellFormedText),
  estimate: fc.option(acceptedNumber),
  done: fc.option(fc.boolean()),
  due: fc.option(realDay),
  site: fc.option(acceptedUrl),
  owner: fc.option(acceptedEmail),
});

const picksArb = fc.array(fc.nat(), { maxLength: 4 });

const linksOf = (ids: readonly RecordId[], picks: readonly number[]) => [
  ...new Set(picks.flatMap((pick) => ids.slice(pick % ids.length, (pick % ids.length) + 1))),
];

const recordsArb = fc.record({
  projects: fc.array(fc.record({ values: projectValues, parents: picksArb }), {
    minLength: 1,
    maxLength: 4,
  }),
  tasks: fc.array(picksArb, { maxLength: 3 }),
  target: fc.nat(),
});

type Records = {
  projects: { values: ValuesOf; parents: number[] }[];
  tasks: number[][];
  target: number;
};

const update = async (table: Table, id: RecordId, values: ValuesOf) =>
  table.apply({
    type: "updateRecord",
    recordId: id,
    expectedVersion: (await table.read(id)).version,
    values,
  });

const deleteOf = async (table: Table, id: RecordId) =>
  table.apply({
    type: "deleteRecord",
    recordId: id,
    expectedVersion: (await table.read(id)).version,
  });

const undo = (doc: Document, seq: Seq) => doc.apply({ type: "undo", seq });

const writeRecords = async ({ projects, tasks }: Setup, records: Records) => {
  const projectIds = await sequentially(
    records.projects,
    async ({ values }) => (await projects.apply({ type: "createRecord", values })).result.recordId,
  );
  await sequentially(records.projects, async ({ parents }, index) => {
    const id = projectIds[index];
    if (id !== undefined) await update(projects, id, { parents: linksOf(projectIds, parents) });
  });
  const taskIds = await sequentially(
    records.tasks,
    async (picks) =>
      (
        await tasks.apply({
          type: "createRecord",
          values: { title: "task", projects: linksOf(projectIds, picks) },
        })
      ).result.recordId,
  );
  const target = projectIds[records.target % projectIds.length];
  if (target === undefined) throw new Error("a Record to delete");
  return { projectIds, taskIds, target };
};

const page = { index: 0, size: 500 };

const holdersOf = async (table: Table, field: string, target: RecordId) =>
  z
    .object({ records: z.array(z.object({ id: recordId })) })
    .parse(
      await untypedQuery(table).query({ filter: [{ field, op: "includes", value: target }], page }),
    )
    .records.map(({ id }) => id);

const clearLinksTo = async ({ projects, tasks }: Setup, target: RecordId) => {
  for (const [table, field] of [
    [projects, "parents"],
    [tasks, "projects"],
  ] as const) {
    for (const holder of await holdersOf(table, field, target)) {
      if (table === projects && holder === target) continue;
      const links = z.array(recordId).parse((await table.read(holder))[field]);
      await update(table, holder, { [field]: links.filter((id) => id !== target) });
    }
  }
};

const readOrGone = async (table: Table, id: RecordId) => {
  try {
    return await table.read(id);
  } catch (error) {
    if (error instanceof UnknownIdError) return "gone";
    throw error;
  }
};

const snapshotOf = async (
  { doc, projects, tasks }: Setup,
  { projectIds, taskIds }: { projectIds: RecordId[]; taskIds: RecordId[] },
) => ({
  schema: await doc.schema(),
  projects: await sequentially(projectIds, (id) => readOrGone(projects, id)),
  tasks: await sequentially(taskIds, (id) => readOrGone(tasks, id)),
});

const expectUnknownRecord = (error: unknown, id: RecordId, path: PropertyKey[] = []) => {
  expect(error).toBeInstanceOf(UnknownIdError);
  expect(error).toMatchObject({ kind: "record", id, path });
};

const recordTouch = (tableId: TableId, id: RecordId): Touch => ({
  kind: "record",
  tableId,
  recordId: id,
});

describe("a deleted Record", () => {
  test("is gone from read, updateRecord, deleteRecord, every Query and every Link, and its id is never reused", async () => {
    await fc.assert(
      fc.asyncProperty(recordsArb, async (records) => {
        await withDocument(async (setup) => {
          const { doc, projects, tasks } = setup;
          const written = await writeRecords(setup, records);
          const { projectIds, target } = written;
          await clearLinksTo(setup, target);
          const version = (await projects.read(target)).version;
          const others = { ...written, projectIds: projectIds.filter((id) => id !== target) };
          const before = await snapshotOf(setup, others);

          const deleted = await projects.apply({
            type: "deleteRecord",
            recordId: target,
            expectedVersion: version,
          });

          expect(deleted).toEqual({ seq: deleted.seq, result: {} });
          expect(await snapshotOf(setup, others)).toEqual(before);
          expectUnknownRecord(await rejectionOf(() => projects.read(target)), target);
          for (const op of [
            { type: "updateRecord", recordId: target, expectedVersion: version, values: {} },
            { type: "deleteRecord", recordId: target, expectedVersion: version },
          ]) {
            expectUnknownRecord(await rejectionOf(() => untyped(projects).apply(op)), target);
          }
          const all = await projects.query({ page });
          expect(all.records.map(({ id }) => id)).toEqual(others.projectIds);
          expect(all.rowCount).toBe(others.projectIds.length);
          const byId = await untypedQuery(projects).query({
            filter: [{ field: "id", op: "in", value: [target, ...others.projectIds.slice(0, 1)] }],
            page,
          });
          expect(byId).toMatchObject({
            records: others.projectIds.slice(0, 1).map((id) => ({ id })),
            rowCount: Math.min(others.projectIds.length, 1),
          });
          expect(await holdersOf(tasks, "projects", target)).toEqual([]);
          for (const [table, field] of [
            [tasks, "projects"],
            [projects, "parents"],
          ] as const) {
            expectUnknownRecord(
              await rejectionOf(() =>
                table.apply({ type: "createRecord", values: { [field]: [target] } }),
              ),
              target,
              ["values", field, 0],
            );
          }
          expect(await snapshotOf(setup, others)).toEqual(before);
          const next = await projects.apply({ type: "createRecord", values: {} });
          expect(next.result.recordId).toBe(recordId.parse(Math.max(...projectIds) + 1));
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

const expectedHolder = (
  { projectsId, tasksId }: Setup,
  records: Records,
  {
    projectIds,
    taskIds,
    target,
  }: { projectIds: RecordId[]; taskIds: RecordId[]; target: RecordId },
) => {
  const projectHolder = records.projects.findIndex(
    ({ parents }, index) =>
      projectIds[index] !== target && linksOf(projectIds, parents).includes(target),
  );
  const holdingProject = projectIds[projectHolder];
  if (holdingProject !== undefined) return recordTouch(projectsId, holdingProject);
  const holdingTask =
    taskIds[records.tasks.findIndex((picks) => linksOf(projectIds, picks).includes(target))];
  return holdingTask === undefined ? undefined : recordTouch(tasksId, holdingTask);
};

describe("deleteRecord is refused, and changes nothing", () => {
  test("with reason linked, naming the first Record that holds a live Link by Table, Field and Record id", async () => {
    await fc.assert(
      fc.asyncProperty(recordsArb, async (generated) => {
        await withDocument(async (setup) => {
          const { doc, projects, tasks } = setup;
          const written = await writeRecords(setup, generated);
          const { target } = written;
          const unheld = expectedHolder(setup, generated, written) === undefined;
          const records = unheld
            ? { ...generated, tasks: [...generated.tasks, [generated.target]] }
            : generated;
          const ids = unheld
            ? {
                ...written,
                taskIds: [
                  ...written.taskIds,
                  (await tasks.apply({ type: "createRecord", values: { projects: [target] } }))
                    .result.recordId,
                ],
              }
            : written;
          const holder = expectedHolder(setup, records, ids);
          const before = await snapshotOf(setup, ids);

          const error = await rejectionOf(() => deleteOf(projects, target));

          expect(error).toBeInstanceOf(ConflictError);
          expect(error).toMatchObject({
            conflict: { reason: "linked", recordId: target, touched: [holder] },
            path: [],
          });
          expect(await snapshotOf(setup, ids)).toEqual(before);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("with reason version when expectedVersion is stale, before any Link is checked", async () => {
    await fc.assert(
      fc.asyncProperty(recordsArb, fc.constantFrom(-1, 1, 7), async (records, by) => {
        await withDocument(async (setup) => {
          const { doc, projects } = setup;
          const written = await writeRecords(setup, records);
          const { target } = written;
          const { version } = await projects.read(target);
          const before = await snapshotOf(setup, written);

          const error = await rejectionOf(() =>
            projects.apply({
              type: "deleteRecord",
              recordId: target,
              expectedVersion: versionAt(version + by),
            }),
          );

          expect(error).toBeInstanceOf(ConflictError);
          expect(error).toMatchObject({
            conflict: { reason: "version", recordId: target, version },
          });
          expect(await snapshotOf(setup, written)).toEqual(before);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("with an UnknownIdError for an id never created, and a ZodError for an invalid Operation first", async () => {
    await withDocument(async (setup) => {
      const { doc, projects } = setup;
      const written = await writeRecords(setup, {
        projects: [{ values: {}, parents: [] }],
        tasks: [],
        target: 0,
      });
      const before = await snapshotOf(setup, written);
      const unknownId = recordId.parse(999);

      expectUnknownRecord(
        await rejectionOf(() =>
          projects.apply({
            type: "deleteRecord",
            recordId: unknownId,
            expectedVersion: versionAt(1),
          }),
        ),
        unknownId,
      );
      for (const [op, path] of [
        [{ type: "deleteRecord", recordId: unknownId }, ["expectedVersion"]],
        [{ type: "deleteRecord", recordId: 0, expectedVersion: 1 }, ["recordId"]],
        [{ type: "deleteRecord", recordId: written.target, expectedVersion: 1, values: {} }, []],
      ] as const) {
        const error = await rejectionOf(() => untyped(projects).apply(op));
        expect(error).toBeInstanceOf(ZodError);
        expect(error instanceof ZodError && error.issues.map((issue) => issue.path)).toEqual<
          unknown[]
        >([path]);
      }
      expect(await snapshotOf(setup, written)).toEqual(before);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });
});

describe("deleteRecord is not refused by", () => {
  test("the Record's own Link to itself", async () => {
    await withDocument(async ({ doc, projects }) => {
      const { recordId: id } = (await projects.apply({ type: "createRecord", values: {} })).result;
      await update(projects, id, { parents: [id] });

      await deleteOf(projects, id);

      expect(await readOrGone(projects, id)).toBe("gone");
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("a Link in a deleted Link Field or in a deleted Table, whose undo is then refused by the delete", async () => {
    for (const removal of ["deleteField", "deleteTable"] as const) {
      await withDocument(async ({ doc, projects, tasks, projectsId, tasksId, fieldIdOf }) => {
        const { recordId: id } = (await projects.apply({ type: "createRecord", values: {} }))
          .result;
        await tasks.apply({ type: "createRecord", values: { projects: [id] } });
        const removed =
          removal === "deleteField"
            ? await doc.apply({
                type: "deleteField",
                fieldId: await fieldIdOf(tasksId, "projects"),
              })
            : await doc.apply({ type: "deleteTable", tableId: tasksId });

        const deleted = await deleteOf(projects, id);

        expect(await readOrGone(projects, id)).toBe("gone");
        expect(await doc.checkInvariants()).toEqual([]);
        const before = await doc.schema();
        const error = await rejectionOf(() => undo(doc, removed.seq));
        expect(error).toBeInstanceOf(ConflictError);
        expect(error).toMatchObject({
          conflict: { reason: "undo", seq: deleted.seq, touched: [recordTouch(projectsId, id)] },
        });
        expect(await doc.schema()).toEqual(before);
      });
    }
  });

  test("Links between Records deleted in the same Batch, wherever in the Batch", async () => {
    await withDocument(async ({ doc, projects, projectsId }) => {
      const ids = await sequentially(
        ["a", "b", "c"],
        async (title) =>
          (await projects.apply({ type: "createRecord", values: { title } })).result.recordId,
      );
      const [a, b, c] = ids;
      if (a === undefined || b === undefined || c === undefined) throw new Error("three Records");
      await update(projects, a, { parents: [b, c] });
      await update(projects, b, { parents: [a] });
      await update(projects, c, { parents: [c, b] });
      const before = await sequentially(ids, (id) => projects.read(id));
      const deleting = (id: RecordId, index: number) => ({
        type: "deleteRecord" as const,
        recordId: id,
        expectedVersion: before[index]?.version ?? versionAt(1),
      });

      const refused = await rejectionOf(() =>
        projects.apply({ type: "batch", operations: [deleting(a, 0), deleting(b, 1)] }),
      );
      expect(refused).toMatchObject({
        conflict: { reason: "linked", recordId: b, touched: [recordTouch(projectsId, c)] },
        path: ["operations", 1],
      });
      expect(await sequentially(ids, (id) => projects.read(id))).toEqual(before);

      const deleted = await projects.apply({
        type: "batch",
        operations: [deleting(c, 2), deleting(a, 0), deleting(b, 1)],
      });
      expect(deleted.result).toEqual([{}, {}, {}]);
      expect(await sequentially(ids, (id) => readOrGone(projects, id))).toEqual([
        "gone",
        "gone",
        "gone",
      ]);
      expect(await doc.checkInvariants()).toEqual([]);

      const undone = await undo(doc, deleted.seq);
      expect(await sequentially(ids, (id) => projects.read(id))).toEqual(before);
      expect(await doc.checkInvariants()).toEqual([]);

      await undo(doc, undone.seq);
      expect(await sequentially(ids, (id) => readOrGone(projects, id))).toEqual([
        "gone",
        "gone",
        "gone",
      ]);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });
});

describe("undo of deleteRecord", () => {
  test("brings the Record back with its id, Values, Links in order, Version and Timestamps, and redo deletes it again", async () => {
    await fc.assert(
      fc.asyncProperty(recordsArb, projectValues, async (records, later) => {
        await withDocument(async (setup) => {
          const { doc, projects } = setup;
          const written = await writeRecords(setup, records);
          const { target } = written;
          await clearLinksTo(setup, target);
          await update(projects, target, later);
          const before = await snapshotOf(setup, written);
          const revision = before.schema.revision;

          const deleted = await deleteOf(projects, target);
          const undone = await undo(doc, deleted.seq);

          expect(await snapshotOf(setup, written)).toEqual(before);
          expect(undone.revision).toBe(revision);
          expect(await doc.checkInvariants()).toEqual([]);

          const redone = await undo(doc, undone.seq);
          expect(await readOrGone(projects, target)).toBe("gone");
          expect(await doc.checkInvariants()).toEqual([]);

          await undo(doc, redone.seq);
          expect(await snapshotOf(setup, written)).toEqual(before);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("restores its Values in deleted Fields, so a later undo of deleteField gets them back", async () => {
    await withDocument(async ({ doc, projects, projectsId, fieldIdOf }) => {
      const other = (await projects.apply({ type: "createRecord", values: {} })).result.recordId;
      const { recordId: id } = (
        await projects.apply({ type: "createRecord", values: { title: "kept", estimate: 4 } })
      ).result;
      await update(projects, id, { parents: [other, id] });
      const before = await projects.read(id);
      const fieldDeletes = await sequentially(["estimate", "parents"], async (name) =>
        doc.apply({ type: "deleteField", fieldId: await fieldIdOf(projectsId, name) }),
      );

      const deleted = await deleteOf(projects, id);
      await undo(doc, deleted.seq);
      for (const { seq } of fieldDeletes.toReversed()) await undo(doc, seq);

      expect(await projects.read(id)).toEqual(before);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("is refused when a Record its Links point at is gone, naming the entry that removed it", async () => {
    await withDocument(async ({ doc, projects, projectsId }) => {
      const [holder, held] = await sequentially(
        ["holder", "held"],
        async (title) =>
          (await projects.apply({ type: "createRecord", values: { title } })).result.recordId,
      );
      if (holder === undefined || held === undefined) throw new Error("two Records");
      await update(projects, holder, { parents: [held] });
      const deleted = await deleteOf(projects, holder);
      const removed = await deleteOf(projects, held);
      const before = await doc.schema();

      const error = await rejectionOf(() => undo(doc, deleted.seq));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: { reason: "undo", seq: removed.seq, touched: [recordTouch(projectsId, held)] },
      });
      expect(await doc.schema()).toEqual(before);
      expect(await readOrGone(projects, holder)).toBe("gone");
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("is refused when its Table is not live, naming the entry that deleted the Table", async () => {
    await withDocument(async ({ doc, projects, projectsId, tasksId }) => {
      const { recordId: id } = (await projects.apply({ type: "createRecord", values: {} })).result;
      const deleted = await deleteOf(projects, id);
      await doc.apply({ type: "deleteTable", tableId: tasksId });
      const removed = await doc.apply({ type: "deleteTable", tableId: projectsId });

      const error = await rejectionOf(() => undo(doc, deleted.seq));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: removed.seq,
          touched: [{ kind: "table", tableId: projectsId }],
        },
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("redo is refused when a live Link to the Record appeared since, naming the entry that wrote it", async () => {
    await withDocument(async ({ doc, projects, tasks, tasksId }) => {
      const { recordId: id } = (await projects.apply({ type: "createRecord", values: {} })).result;
      const deleted = await deleteOf(projects, id);
      const undone = await undo(doc, deleted.seq);
      const linking = await tasks.apply({ type: "createRecord", values: { projects: [id] } });
      const before = await projects.read(id);

      const error = await rejectionOf(() => undo(doc, undone.seq));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: linking.seq,
          touched: [recordTouch(tasksId, linking.result.recordId)],
        },
      });
      expect(await projects.read(id)).toEqual(before);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });
});
