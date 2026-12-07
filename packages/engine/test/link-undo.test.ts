import { describe, expect, test } from "bun:test";

import { ConflictError, type Document, openDocument, type Table } from "@tablecore/engine";
import type { RecordId, Seq, TableId, ValuesOf } from "@tablecore/schema";
import fc from "fast-check";

import { rejectionOf, sequentially, stamped, testClock } from "./support.ts";

type Holder = "task" | "project";

type Setup = {
  doc: Document;
  tableIdOf: Record<Holder, TableId>;
  tableOf: Record<Holder, Table>;
  projects: RecordId[];
  createProject: () => Promise<{ seq: Seq; recordId: RecordId }>;
};

const linkFieldOf: Record<Holder, string> = { task: "projects", project: "parents" };

const withTasks = async (projectCount: number, run: (setup: Setup) => Promise<void> | void) => {
  const doc = await openDocument(":memory:", { clock: testClock });
  try {
    const projectsId = (
      await doc.apply({
        type: "createTable",
        name: "projects",
        label: "Projects",
        fields: [{ name: "title", label: "Title", fieldType: "text" }],
      })
    ).result.tableId;
    await doc.apply({
      type: "addField",
      tableId: projectsId,
      name: "parents",
      label: "Parents",
      fieldType: "link",
      targetTableId: projectsId,
    });
    const tasksId = (
      await doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [
          { name: "title", label: "Title", fieldType: "text" },
          { name: "projects", label: "Projects", fieldType: "link", targetTableId: projectsId },
        ],
      })
    ).result.tableId;
    const [projectsTable, tasksTable] = await sequentially((await doc.schema()).tables, ({ id }) =>
      doc.table(id),
    );
    if (projectsTable === undefined || tasksTable === undefined) throw new Error("both Tables");
    const createProject = async () => {
      const { seq, result } = await projectsTable.apply({ type: "createRecord", values: {} });
      return { seq, recordId: result.recordId };
    };
    await run({
      doc,
      tableIdOf: { task: tasksId, project: projectsId },
      tableOf: { task: tasksTable, project: projectsTable },
      projects: await sequentially(
        Array.from({ length: projectCount }),
        async () => (await createProject()).recordId,
      ),
      createProject,
    });
  } finally {
    await doc.close();
  }
};

const linksOf = (projects: RecordId[], picks: number[]) => [
  ...new Set(
    picks.flatMap((pick) => projects.slice(pick % projects.length, (pick % projects.length) + 1)),
  ),
];

const picksArb = fc.array(fc.nat(), { maxLength: 6 });

const countArb = fc.integer({ min: 1, max: 5 });

const holderArb = fc.constantFrom<Holder>("task", "project");

const readOrGone = async (table: Table, id: RecordId) => {
  try {
    return await table.read(id);
  } catch {
    return "gone";
  }
};

const snapshotOf = async ({ doc, tableOf }: Setup, ids: Record<Holder, RecordId[]>) => ({
  schema: await doc.schema(),
  tasks: await sequentially(ids.task, (id) => readOrGone(tableOf.task, id)),
  projects: await sequentially(ids.project, (id) => readOrGone(tableOf.project, id)),
});

const update = async (table: Table, recordId: RecordId, values: ValuesOf) =>
  table.apply({
    type: "updateRecord",
    recordId,
    expectedVersion: (await table.read(recordId)).version,
    values,
  });

const writeLink = async (
  { tableOf, projects }: Setup,
  holder: Holder,
  byCreate: boolean,
  links: RecordId[],
) => {
  const table = tableOf[holder];
  const field = linkFieldOf[holder];
  if (byCreate) {
    const { seq, result } = await table.apply({ type: "createRecord", values: { [field]: links } });
    return { seq, recordId: result.recordId };
  }
  const recordId =
    holder === "task"
      ? (await table.apply({ type: "createRecord", values: {} })).result.recordId
      : projects[0];
  if (recordId === undefined) throw new Error("a Record to hold the Link");
  return { seq: (await update(table, recordId, { [field]: links })).seq, recordId };
};

describe("undo of Link writes", () => {
  test("undo of updateRecord restores the earlier list and Version, and its undo redoes it", async () => {
    await fc.assert(
      fc.asyncProperty(
        countArb,
        holderArb,
        picksArb,
        picksArb,
        async (count, holder, first, second) => {
          await withTasks(count, async (setup) => {
            const { doc, projects } = setup;
            const table = setup.tableOf[holder];
            const field = linkFieldOf[holder];
            const created = await table.apply({
              type: "createRecord",
              values: { title: "t", [field]: linksOf(projects, first) },
            });
            const { recordId } = created.result;
            const updated = await update(table, recordId, { [field]: linksOf(projects, second) });

            const undone = await doc.apply({ type: "undo", seq: updated.seq });

            expect(await table.read(recordId)).toEqual({
              id: recordId,
              version: created.result.version,
              ...stamped,
              title: "t",
              [field]: linksOf(projects, first),
            });
            expect(await doc.checkInvariants()).toEqual([]);

            await doc.apply({ type: "undo", seq: undone.seq });

            expect(await table.read(recordId)).toEqual({
              id: recordId,
              version: updated.result.version,
              ...stamped,
              title: "t",
              [field]: linksOf(projects, second),
            });
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("undo of createRecord removes the Record with its Links, and its undo brings both back", async () => {
    await fc.assert(
      fc.asyncProperty(countArb, holderArb, picksArb, async (count, holder, picks) => {
        await withTasks(count, async (setup) => {
          const { doc, projects } = setup;
          const table = setup.tableOf[holder];
          const field = linkFieldOf[holder];
          const created = await table.apply({
            type: "createRecord",
            values: { [field]: linksOf(projects, picks) },
          });
          const { recordId } = created.result;

          const undone = await doc.apply({ type: "undo", seq: created.seq });

          expect(await readOrGone(table, recordId)).toBe("gone");
          expect(await doc.checkInvariants()).toEqual([]);

          await doc.apply({ type: "undo", seq: undone.seq });

          expect(await table.read(recordId)).toEqual({
            id: recordId,
            version: created.result.version,
            ...stamped,
            title: null,
            [field]: linksOf(projects, picks),
          });
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("is refused with a Conflict by Version when a later entry changed the Record", async () => {
    await fc.assert(
      fc.asyncProperty(
        countArb,
        holderArb,
        picksArb,
        picksArb,
        fc.boolean(),
        async (count, holder, first, second, laterLink) => {
          await withTasks(count, async (setup) => {
            const { doc, projects } = setup;
            const table = setup.tableOf[holder];
            const field = linkFieldOf[holder];
            const { recordId } = (
              await table.apply({
                type: "createRecord",
                values: { [field]: linksOf(projects, first) },
              })
            ).result;
            const updated = await update(table, recordId, { [field]: linksOf(projects, second) });
            const later = await update(
              table,
              recordId,
              laterLink ? { [field]: linksOf(projects, first) } : { title: "later" },
            );
            const ids = {
              task: holder === "task" ? [recordId] : [],
              project: [...projects, recordId],
            };
            const before = await snapshotOf(setup, ids);

            const error = await rejectionOf(() => doc.apply({ type: "undo", seq: updated.seq }));

            expect(error).toBeInstanceOf(ConflictError);
            expect(error).toMatchObject({
              conflict: {
                reason: "undo",
                seq: later.seq,
                touched: [{ kind: "record", tableId: setup.tableIdOf[holder], recordId }],
              },
            });
            expect(await snapshotOf(setup, ids)).toEqual(before);
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });
});

describe("undo of createRecord of a linked Record", () => {
  test("is refused with the seq of the entry that wrote the Link, and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        countArb,
        picksArb,
        holderArb,
        fc.boolean(),
        fc.boolean(),
        async (count, picks, holder, byCreate, laterTitle) => {
          await withTasks(count, async (setup) => {
            const { doc, projects, createProject } = setup;
            const target = await createProject();
            const written = await writeLink(setup, holder, byCreate, [
              ...linksOf(projects, picks),
              target.recordId,
            ]);
            if (laterTitle)
              await update(setup.tableOf[holder], written.recordId, { title: "later" });
            const ids = {
              task: holder === "task" ? [written.recordId] : [],
              project: [...projects, target.recordId, written.recordId],
            };
            const before = await snapshotOf(setup, ids);

            const error = await rejectionOf(() => doc.apply({ type: "undo", seq: target.seq }));

            expect(error).toBeInstanceOf(ConflictError);
            expect(error).toMatchObject({
              conflict: {
                reason: "undo",
                seq: written.seq,
                touched: [
                  { kind: "record", tableId: setup.tableIdOf[holder], recordId: written.recordId },
                ],
              },
            });
            expect(await snapshotOf(setup, ids)).toEqual(before);
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("is allowed once no live Link holds the Record", async () => {
    await fc.assert(
      fc.asyncProperty(
        countArb,
        picksArb,
        holderArb,
        fc.constantFrom("undo", "update", "deleteField"),
        async (count, picks, holder, release) => {
          await withTasks(count, async (setup) => {
            const { doc, projects, createProject } = setup;
            const target = await createProject();
            const written = await writeLink(setup, holder, true, [
              ...linksOf(projects, picks),
              target.recordId,
            ]);
            if (release === "undo") await doc.apply({ type: "undo", seq: written.seq });
            if (release === "update") {
              await update(setup.tableOf[holder], written.recordId, {
                [linkFieldOf[holder]]: linksOf(projects, picks),
              });
            }
            if (release === "deleteField") {
              const table = (await doc.schema()).tables.find(
                ({ id }) => id === setup.tableIdOf[holder],
              );
              const link = table?.fields.find(({ name }) => name === linkFieldOf[holder]);
              if (table === undefined || link === undefined) throw new Error("the Link Field");
              await doc.apply({ type: "deleteField", fieldId: link.id });
            }

            await doc.apply({ type: "undo", seq: target.seq });

            expect(await readOrGone(setup.tableOf.project, target.recordId)).toBe("gone");
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });
});

describe("undo that would restore a Link to a Record removed since", () => {
  test("of updateRecord is refused with the seq of the entry that removed it, and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        countArb,
        picksArb,
        holderArb,
        fc.boolean(),
        async (count, picks, holder, byCreate) => {
          await withTasks(count, async (setup) => {
            const { doc, projects, createProject } = setup;
            const target = await createProject();
            const written = await writeLink(setup, holder, byCreate, [
              ...linksOf(projects, picks),
              target.recordId,
            ]);
            const cleared = await update(setup.tableOf[holder], written.recordId, {
              [linkFieldOf[holder]]: linksOf(projects, picks),
            });
            const removed = await doc.apply({ type: "undo", seq: target.seq });
            const ids = {
              task: holder === "task" ? [written.recordId] : [],
              project: [...projects, target.recordId, written.recordId],
            };
            const before = await snapshotOf(setup, ids);

            const error = await rejectionOf(() => doc.apply({ type: "undo", seq: cleared.seq }));

            expect(error).toBeInstanceOf(ConflictError);
            expect(error).toMatchObject({
              conflict: {
                reason: "undo",
                seq: removed.seq,
                touched: [
                  { kind: "record", tableId: setup.tableIdOf.project, recordId: target.recordId },
                ],
              },
            });
            expect(await snapshotOf(setup, ids)).toEqual(before);
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("of an undo of createRecord is refused with the seq of the entry that removed it, and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(countArb, picksArb, holderArb, async (count, picks, holder) => {
        await withTasks(count, async (setup) => {
          const { doc, projects, createProject } = setup;
          const target = await createProject();
          const written = await writeLink(setup, holder, true, [
            ...linksOf(projects, picks),
            target.recordId,
          ]);
          const unwritten = await doc.apply({ type: "undo", seq: written.seq });
          const removed = await doc.apply({ type: "undo", seq: target.seq });
          const ids = {
            task: holder === "task" ? [written.recordId] : [],
            project: [...projects, target.recordId, written.recordId],
          };
          const before = await snapshotOf(setup, ids);

          const error = await rejectionOf(() => doc.apply({ type: "undo", seq: unwritten.seq }));

          expect(error).toBeInstanceOf(ConflictError);
          expect(error).toMatchObject({
            conflict: {
              reason: "undo",
              seq: removed.seq,
              touched: [
                { kind: "record", tableId: setup.tableIdOf.project, recordId: target.recordId },
              ],
            },
          });
          expect(await snapshotOf(setup, ids)).toEqual(before);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("is allowed again once the Record is back", async () => {
    await fc.assert(
      fc.asyncProperty(countArb, picksArb, holderArb, async (count, picks, holder) => {
        await withTasks(count, async (setup) => {
          const { doc, projects, createProject } = setup;
          const target = await createProject();
          const links = [...linksOf(projects, picks), target.recordId];
          const written = await writeLink(setup, holder, true, links);
          const cleared = await update(setup.tableOf[holder], written.recordId, {
            [linkFieldOf[holder]]: linksOf(projects, picks),
          });
          const removed = await doc.apply({ type: "undo", seq: target.seq });
          await doc.apply({ type: "undo", seq: removed.seq });

          await doc.apply({ type: "undo", seq: cleared.seq });

          expect((await setup.tableOf[holder].read(written.recordId))[linkFieldOf[holder]]).toEqual(
            links,
          );
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
