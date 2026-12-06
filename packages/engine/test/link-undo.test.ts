import { describe, expect, test } from "bun:test";

import { ConflictError, type Document, openDocument, type Table } from "@tablecore/engine";
import type { RecordId, Seq, TableId, ValuesOf } from "@tablecore/schema";
import fc from "fast-check";

import { rejectionOf, stamped, testClock } from "./support.ts";

type Holder = "task" | "project";

type Setup = {
  doc: Document;
  tableIdOf: Record<Holder, TableId>;
  tableOf: Record<Holder, Table>;
  projects: RecordId[];
  createProject: () => { seq: Seq; recordId: RecordId };
};

const linkFieldOf: Record<Holder, string> = { task: "projects", project: "parents" };

const withTasks = (projectCount: number, run: (setup: Setup) => void) => {
  const doc = openDocument(":memory:", { clock: testClock });
  try {
    const projectsId = doc.apply({
      type: "createTable",
      name: "projects",
      label: "Projects",
      fields: [{ name: "title", label: "Title", fieldType: "text" }],
    }).result.tableId;
    doc.apply({
      type: "addField",
      tableId: projectsId,
      name: "parents",
      label: "Parents",
      fieldType: "link",
      targetTableId: projectsId,
    });
    const tasksId = doc.apply({
      type: "createTable",
      name: "tasks",
      label: "Tasks",
      fields: [
        { name: "title", label: "Title", fieldType: "text" },
        { name: "projects", label: "Projects", fieldType: "link", targetTableId: projectsId },
      ],
    }).result.tableId;
    const [projectsTable, tasksTable] = doc.schema().tables.map(({ id }) => doc.table(id));
    if (projectsTable === undefined || tasksTable === undefined) throw new Error("both Tables");
    const createProject = () => {
      const { seq, result } = projectsTable.apply({ type: "createRecord", values: {} });
      return { seq, recordId: result.recordId };
    };
    run({
      doc,
      tableIdOf: { task: tasksId, project: projectsId },
      tableOf: { task: tasksTable, project: projectsTable },
      projects: Array.from({ length: projectCount }, () => createProject().recordId),
      createProject,
    });
  } finally {
    doc.close();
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

const readOrGone = (table: Table, id: RecordId) => {
  try {
    return table.read(id);
  } catch {
    return "gone";
  }
};

const snapshotOf = ({ doc, tableOf }: Setup, ids: Record<Holder, RecordId[]>) => ({
  schema: doc.schema(),
  tasks: ids.task.map((id) => readOrGone(tableOf.task, id)),
  projects: ids.project.map((id) => readOrGone(tableOf.project, id)),
});

const update = (table: Table, recordId: RecordId, values: ValuesOf) =>
  table.apply({
    type: "updateRecord",
    recordId,
    expectedVersion: table.read(recordId).version,
    values,
  });

const writeLink = (
  { tableOf, projects }: Setup,
  holder: Holder,
  byCreate: boolean,
  links: RecordId[],
) => {
  const table = tableOf[holder];
  const field = linkFieldOf[holder];
  if (byCreate) {
    const { seq, result } = table.apply({ type: "createRecord", values: { [field]: links } });
    return { seq, recordId: result.recordId };
  }
  const recordId =
    holder === "task"
      ? table.apply({ type: "createRecord", values: {} }).result.recordId
      : projects[0];
  if (recordId === undefined) throw new Error("a Record to hold the Link");
  return { seq: update(table, recordId, { [field]: links }).seq, recordId };
};

describe("undo of Link writes", () => {
  test("undo of updateRecord restores the earlier list and Version, and its undo redoes it", () => {
    fc.assert(
      fc.property(countArb, holderArb, picksArb, picksArb, (count, holder, first, second) => {
        withTasks(count, (setup) => {
          const { doc, projects } = setup;
          const table = setup.tableOf[holder];
          const field = linkFieldOf[holder];
          const created = table.apply({
            type: "createRecord",
            values: { title: "t", [field]: linksOf(projects, first) },
          });
          const { recordId } = created.result;
          const updated = update(table, recordId, { [field]: linksOf(projects, second) });

          const undone = doc.apply({ type: "undo", seq: updated.seq });

          expect(table.read(recordId)).toEqual({
            id: recordId,
            version: created.result.version,
            ...stamped,
            title: "t",
            [field]: linksOf(projects, first),
          });
          expect(doc.checkInvariants()).toEqual([]);

          doc.apply({ type: "undo", seq: undone.seq });

          expect(table.read(recordId)).toEqual({
            id: recordId,
            version: updated.result.version,
            ...stamped,
            title: "t",
            [field]: linksOf(projects, second),
          });
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("undo of createRecord removes the Record with its Links, and its undo brings both back", () => {
    fc.assert(
      fc.property(countArb, holderArb, picksArb, (count, holder, picks) => {
        withTasks(count, (setup) => {
          const { doc, projects } = setup;
          const table = setup.tableOf[holder];
          const field = linkFieldOf[holder];
          const created = table.apply({
            type: "createRecord",
            values: { [field]: linksOf(projects, picks) },
          });
          const { recordId } = created.result;

          const undone = doc.apply({ type: "undo", seq: created.seq });

          expect(readOrGone(table, recordId)).toBe("gone");
          expect(doc.checkInvariants()).toEqual([]);

          doc.apply({ type: "undo", seq: undone.seq });

          expect(table.read(recordId)).toEqual({
            id: recordId,
            version: created.result.version,
            ...stamped,
            title: null,
            [field]: linksOf(projects, picks),
          });
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("is refused with a Conflict by Version when a later entry changed the Record", () => {
    fc.assert(
      fc.property(
        countArb,
        holderArb,
        picksArb,
        picksArb,
        fc.boolean(),
        (count, holder, first, second, laterLink) => {
          withTasks(count, (setup) => {
            const { doc, projects } = setup;
            const table = setup.tableOf[holder];
            const field = linkFieldOf[holder];
            const { recordId } = table.apply({
              type: "createRecord",
              values: { [field]: linksOf(projects, first) },
            }).result;
            const updated = update(table, recordId, { [field]: linksOf(projects, second) });
            const later = update(
              table,
              recordId,
              laterLink ? { [field]: linksOf(projects, first) } : { title: "later" },
            );
            const ids = {
              task: holder === "task" ? [recordId] : [],
              project: [...projects, recordId],
            };
            const before = snapshotOf(setup, ids);

            const error = rejectionOf(() => doc.apply({ type: "undo", seq: updated.seq }));

            expect(error).toBeInstanceOf(ConflictError);
            expect(error).toMatchObject({
              conflict: {
                reason: "undo",
                seq: later.seq,
                touched: [{ kind: "record", tableId: setup.tableIdOf[holder], recordId }],
              },
            });
            expect(snapshotOf(setup, ids)).toEqual(before);
            expect(doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });
});

describe("undo of createRecord of a linked Record", () => {
  test("is refused with the seq of the entry that wrote the Link, and changes nothing", () => {
    fc.assert(
      fc.property(
        countArb,
        picksArb,
        holderArb,
        fc.boolean(),
        fc.boolean(),
        (count, picks, holder, byCreate, laterTitle) => {
          withTasks(count, (setup) => {
            const { doc, projects, createProject } = setup;
            const target = createProject();
            const written = writeLink(setup, holder, byCreate, [
              ...linksOf(projects, picks),
              target.recordId,
            ]);
            if (laterTitle) update(setup.tableOf[holder], written.recordId, { title: "later" });
            const ids = {
              task: holder === "task" ? [written.recordId] : [],
              project: [...projects, target.recordId, written.recordId],
            };
            const before = snapshotOf(setup, ids);

            const error = rejectionOf(() => doc.apply({ type: "undo", seq: target.seq }));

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
            expect(snapshotOf(setup, ids)).toEqual(before);
            expect(doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("is allowed once no live Link holds the Record", () => {
    fc.assert(
      fc.property(
        countArb,
        picksArb,
        holderArb,
        fc.constantFrom("undo", "update", "deleteField"),
        (count, picks, holder, release) => {
          withTasks(count, (setup) => {
            const { doc, projects, createProject } = setup;
            const target = createProject();
            const written = writeLink(setup, holder, true, [
              ...linksOf(projects, picks),
              target.recordId,
            ]);
            if (release === "undo") doc.apply({ type: "undo", seq: written.seq });
            if (release === "update") {
              update(setup.tableOf[holder], written.recordId, {
                [linkFieldOf[holder]]: linksOf(projects, picks),
              });
            }
            if (release === "deleteField") {
              const table = doc.schema().tables.find(({ id }) => id === setup.tableIdOf[holder]);
              const link = table?.fields.find(({ name }) => name === linkFieldOf[holder]);
              if (table === undefined || link === undefined) throw new Error("the Link Field");
              doc.apply({ type: "deleteField", fieldId: link.id });
            }

            doc.apply({ type: "undo", seq: target.seq });

            expect(readOrGone(setup.tableOf.project, target.recordId)).toBe("gone");
            expect(doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });
});

describe("undo that would restore a Link to a Record removed since", () => {
  test("of updateRecord is refused with the seq of the entry that removed it, and changes nothing", () => {
    fc.assert(
      fc.property(countArb, picksArb, holderArb, fc.boolean(), (count, picks, holder, byCreate) => {
        withTasks(count, (setup) => {
          const { doc, projects, createProject } = setup;
          const target = createProject();
          const written = writeLink(setup, holder, byCreate, [
            ...linksOf(projects, picks),
            target.recordId,
          ]);
          const cleared = update(setup.tableOf[holder], written.recordId, {
            [linkFieldOf[holder]]: linksOf(projects, picks),
          });
          const removed = doc.apply({ type: "undo", seq: target.seq });
          const ids = {
            task: holder === "task" ? [written.recordId] : [],
            project: [...projects, target.recordId, written.recordId],
          };
          const before = snapshotOf(setup, ids);

          const error = rejectionOf(() => doc.apply({ type: "undo", seq: cleared.seq }));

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
          expect(snapshotOf(setup, ids)).toEqual(before);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("of an undo of createRecord is refused with the seq of the entry that removed it, and changes nothing", () => {
    fc.assert(
      fc.property(countArb, picksArb, holderArb, (count, picks, holder) => {
        withTasks(count, (setup) => {
          const { doc, projects, createProject } = setup;
          const target = createProject();
          const written = writeLink(setup, holder, true, [
            ...linksOf(projects, picks),
            target.recordId,
          ]);
          const unwritten = doc.apply({ type: "undo", seq: written.seq });
          const removed = doc.apply({ type: "undo", seq: target.seq });
          const ids = {
            task: holder === "task" ? [written.recordId] : [],
            project: [...projects, target.recordId, written.recordId],
          };
          const before = snapshotOf(setup, ids);

          const error = rejectionOf(() => doc.apply({ type: "undo", seq: unwritten.seq }));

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
          expect(snapshotOf(setup, ids)).toEqual(before);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("is allowed again once the Record is back", () => {
    fc.assert(
      fc.property(countArb, picksArb, holderArb, (count, picks, holder) => {
        withTasks(count, (setup) => {
          const { doc, projects, createProject } = setup;
          const target = createProject();
          const links = [...linksOf(projects, picks), target.recordId];
          const written = writeLink(setup, holder, true, links);
          const cleared = update(setup.tableOf[holder], written.recordId, {
            [linkFieldOf[holder]]: linksOf(projects, picks),
          });
          const removed = doc.apply({ type: "undo", seq: target.seq });
          doc.apply({ type: "undo", seq: removed.seq });

          doc.apply({ type: "undo", seq: cleared.seq });

          expect(setup.tableOf[holder].read(written.recordId)[linkFieldOf[holder]]).toEqual(links);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
