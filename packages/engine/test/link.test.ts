import { describe, expect, test } from "bun:test";

import { type Document, openDocument, type Table, UnknownIdError } from "@tablecore/engine";
import {
  type CreateTableInput,
  type RecordId,
  recordId,
  type TableId,
  tableId,
} from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import {
  corruptDocument,
  rejectionOf,
  sequentially,
  stamped,
  testClock,
  untyped,
} from "./support.ts";

const projectsTable = {
  type: "createTable",
  name: "projects",
  label: "Projects",
  fields: [{ name: "title", label: "Title", fieldType: "text" }],
} as const satisfies CreateTableInput;

const withProjects = async (
  run: (
    doc: Document,
    projects: { tableId: TableId<typeof projectsTable.fields> },
  ) => Promise<void> | void,
) => {
  const doc = await openDocument(":memory:", { clock: testClock });
  try {
    await run(doc, (await doc.apply(projectsTable)).result);
  } finally {
    await doc.close();
  }
};

const createProjects = (
  doc: Document,
  tableId: TableId<typeof projectsTable.fields>,
  count: number,
) =>
  sequentially(Array.from({ length: count }), async (_, i): Promise<RecordId> => {
    const { result } = await (
      await doc.table(tableId)
    ).apply({ type: "createRecord", values: { title: `p${i}` } });
    return result.recordId;
  });

const tasksFields = (target: TableId) =>
  [
    { name: "title", label: "Title", fieldType: "text" },
    { name: "projects", label: "Projects", fieldType: "link", targetTableId: target },
  ] as const;

type TasksFields = ReturnType<typeof tasksFields>;

const withTasks = (
  projectCount: number,
  run: (setup: {
    doc: Document;
    tasks: Table<TasksFields>;
    projects: RecordId[];
    others: RecordId[];
  }) => Promise<void> | void,
) =>
  withProjects(async (doc, { tableId }) => {
    const projects = await createProjects(doc, tableId, projectCount);
    const created = await doc.apply({
      type: "createTable",
      name: "tasks",
      label: "Tasks",
      fields: tasksFields(tableId),
    });
    const tasks = await doc.table(created.result.tableId);
    const others = await sequentially(
      Array.from({ length: projectCount + 2 }),
      async () => (await tasks.apply({ type: "createRecord", values: {} })).result.recordId,
    );
    await run({ doc, tasks, projects, others });
  });

const linksOf = (projects: RecordId[], picks: number[]) => [
  ...new Set(
    picks.flatMap((pick) => projects.slice(pick % projects.length, (pick % projects.length) + 1)),
  ),
];

const picksArb = fc.array(fc.nat(), { maxLength: 6 });

describe("Link Values", () => {
  test("a Link Value reads back in the order written, by createRecord and updateRecord", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        picksArb,
        picksArb,
        async (count, first, second) => {
          await withTasks(count, async ({ doc, tasks, projects }) => {
            const created = (
              await tasks.apply({
                type: "createRecord",
                values: { projects: linksOf(projects, first) },
              })
            ).result;
            expect((await tasks.read(created.recordId)).projects).toEqual(linksOf(projects, first));

            const updated = (
              await tasks.apply({
                type: "updateRecord",
                recordId: created.recordId,
                expectedVersion: created.version,
                values: { projects: linksOf(projects, second) },
              })
            ).result;

            expect(await tasks.read(created.recordId)).toEqual({
              id: created.recordId,
              version: updated.version,
              ...stamped,
              title: null,
              projects: linksOf(projects, second),
            });
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("null and no Links read as [], never null", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), picksArb, async (count, picks) => {
        await withTasks(count, async ({ doc, tasks, projects }) => {
          const unwritten = (await tasks.apply({ type: "createRecord", values: {} })).result;
          const cleared = (await tasks.apply({ type: "createRecord", values: { projects: null } }))
            .result;
          const linked = (
            await tasks.apply({
              type: "createRecord",
              values: { projects: linksOf(projects, picks) },
            })
          ).result;
          await tasks.apply({
            type: "updateRecord",
            recordId: linked.recordId,
            expectedVersion: linked.version,
            values: { projects: null },
          });

          expect((await tasks.read(unwritten.recordId)).projects).toEqual([]);
          expect((await tasks.read(cleared.recordId)).projects).toEqual([]);
          expect((await tasks.read(linked.recordId)).projects).toEqual([]);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("a Link Value with a duplicate is rejected at the duplicate and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        picksArb,
        fc.nat(),
        fc.nat(),
        async (count, picks, duplicated, at) => {
          await withTasks(count, async ({ doc, tasks, projects }) => {
            const before = linksOf(projects, picks);
            const created = (
              await tasks.apply({
                type: "createRecord",
                values: { projects: before },
              })
            ).result;
            const unique = linksOf(projects, [...picks, duplicated]);
            const copy = unique[duplicated % unique.length];
            if (copy === undefined) throw new Error("a Link to duplicate");
            const original = unique.indexOf(copy);
            const index = (at % unique.length) + 1;
            const withDuplicate = unique.toSpliced(index, 0, copy);
            const later = original < index ? index : original + 1;

            const error = await rejectionOf(() =>
              tasks.apply({
                type: "updateRecord",
                recordId: created.recordId,
                expectedVersion: created.version,
                values: { projects: withDuplicate },
              }),
            );

            expect(error).toBeInstanceOf(ZodError);
            expect(error instanceof ZodError && error.issues.map(({ path }) => path)).toEqual([
              ["values", "projects", later],
            ]);
            expect(await tasks.read(created.recordId)).toEqual({
              id: created.recordId,
              version: created.version,
              ...stamped,
              title: null,
              projects: before,
            });
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("a recordId that is not a live Record of the target Table is rejected naming the Field and position, and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        picksArb,
        picksArb,
        fc.boolean(),
        async (count, before, picks, foreign) => {
          await withTasks(count, async ({ doc, tasks, projects, others }) => {
            const created = (
              await tasks.apply({
                type: "createRecord",
                values: { projects: linksOf(projects, before) },
              })
            ).result;
            const read = await tasks.read(created.recordId);
            const valid = linksOf(projects, picks);
            const missing = foreign
              ? others.find((id) => !projects.includes(id))
              : recordId.parse(Math.max(...projects, ...others) + 1);
            if (missing === undefined) throw new Error("a recordId outside the projects Table");
            const index = picks.length % (valid.length + 1);
            const written = valid.toSpliced(index, 0, missing);

            for (const write of [
              () => tasks.apply({ type: "createRecord", values: { projects: written } }),
              () =>
                tasks.apply({
                  type: "updateRecord",
                  recordId: created.recordId,
                  expectedVersion: created.version,
                  values: { title: "changed", projects: written },
                }),
            ]) {
              const schema = await doc.schema();
              const error = await rejectionOf(write);

              expect(error).toBeInstanceOf(UnknownIdError);
              expect(error).toMatchObject({
                kind: "record",
                id: missing,
                path: ["values", "projects", index],
              });
              expect(await doc.schema()).toEqual(schema);
              expect(await tasks.read(created.recordId)).toEqual(read);
            }
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("a Link Value that is not a list of recordIds is rejected with a ZodError at the Field", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.integer({ min: 1, max: 3 }),
          fc.constantFrom("1", true, {}, [0], [-1], [1.5], ["1"], [null]),
        ),
        async (bad) => {
          await withTasks(3, async ({ doc, tasks }) => {
            const error = await rejectionOf(() =>
              untyped(tasks).apply({ type: "createRecord", values: { projects: bad } }),
            );

            expect(error).toBeInstanceOf(ZodError);
            expect(
              error instanceof ZodError &&
                error.issues.every(({ path }) => path[0] === "values" && path[1] === "projects"),
            ).toBe(true);
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });
});

describe("Link Fields", () => {
  test("addField adds a Link Field that schema() shows with its targetTableId", async () => {
    await withProjects(async (doc, projects) => {
      const tasks = await doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [],
      });
      const { result } = await doc.apply({
        type: "addField",
        tableId: tasks.result.tableId,
        name: "projects",
        label: "Projects",
        fieldType: "link",
        targetTableId: projects.tableId,
      });

      expect((await doc.schema()).tables[1]?.fields).toEqual<unknown>([
        {
          id: result.fieldId,
          name: "projects",
          label: "Projects",
          fieldType: "link",
          targetTableId: projects.tableId,
        },
      ]);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("a Link Value written with createRecord reads back in the order written", async () => {
    await withProjects(async (doc, projects) => {
      const [first, second, third] = await createProjects(doc, projects.tableId, 3);
      const created = await doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [
          {
            name: "projects",
            label: "Projects",
            fieldType: "link",
            targetTableId: projects.tableId,
          },
        ],
      });
      const tasks = await doc.table(created.result.tableId);
      const links = [third, first, second].filter((id) => id !== undefined);

      const { result } = await tasks.apply({ type: "createRecord", values: { projects: links } });

      expect(await tasks.read(result.recordId)).toEqual({
        id: result.recordId,
        version: result.version,
        ...stamped,
        projects: links,
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("createTable and addField reject a Link to a Table that does not exist, and change nothing", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.boolean(), async (deleted, viaAddField) => {
        await withProjects(async (doc, projects) => {
          const holder = (
            await doc.apply({
              type: "createTable",
              name: "tasks",
              label: "Tasks",
              fields: [],
            })
          ).result.tableId;
          const missing = deleted ? projects.tableId : tableId.parse(holder + 1);
          if (deleted) await doc.apply({ type: "deleteTable", tableId: projects.tableId });
          const schema = await doc.schema();
          const link = {
            name: "parent",
            label: "Parent",
            fieldType: "link",
            targetTableId: missing,
          } as const;

          const error = await rejectionOf(async () =>
            viaAddField
              ? await doc.apply({ type: "addField", tableId: holder, ...link })
              : await doc.apply({
                  type: "createTable",
                  name: "other",
                  label: "Other",
                  fields: [link],
                }),
          );

          expect(error).toBeInstanceOf(UnknownIdError);
          expect(error).toMatchObject({
            kind: "table",
            id: missing,
            path: viaAddField ? ["targetTableId"] : ["fields", 0, "targetTableId"],
          });
          expect(await doc.schema()).toEqual(schema);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("createTable rejects a Link to the Table it creates", async () => {
    await withProjects(async (doc, projects) => {
      const next = tableId.parse(projects.tableId + 1);

      const error = await rejectionOf(() =>
        doc.apply({
          type: "createTable",
          name: "tasks",
          label: "Tasks",
          fields: [{ name: "parent", label: "Parent", fieldType: "link", targetTableId: next }],
        }),
      );

      expect(error).toMatchObject({ kind: "table", id: next });
      expect((await doc.schema()).tables.map(({ name }) => name)).toEqual<string[]>(["projects"]);
    });
  });

  test("a Link of a Table to itself, added with addField, holds Records of that Table", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), picksArb, async (count, picks) => {
        await withProjects(async (doc, projects) => {
          const ids = await createProjects(doc, projects.tableId, count);
          await doc.apply({
            type: "addField",
            tableId: projects.tableId,
            name: "parents",
            label: "Parents",
            fieldType: "link",
            targetTableId: projects.tableId,
          });
          const table = await doc.table((await doc.schema()).tables[0]?.id ?? projects.tableId);
          const [first] = ids;
          if (first === undefined) throw new Error("a project");
          const read = await table.read(first);

          await table.apply({
            type: "updateRecord",
            recordId: first,
            expectedVersion: read.version,
            values: { parents: linksOf(ids, picks) },
          });

          expect((await table.read(first))["parents"]).toEqual(linksOf(ids, picks));
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("schema() shows targetTableId on Link Fields only", async () => {
    await withProjects(async (doc, projects) => {
      const created = await doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [
          { name: "title", label: "Title", fieldType: "text" },
          { name: "estimate", label: "Estimate", fieldType: "number" },
          { name: "done", label: "Done", fieldType: "checkbox" },
          { name: "due", label: "Due", fieldType: "date" },
          {
            name: "projects",
            label: "Projects",
            fieldType: "link",
            targetTableId: projects.tableId,
          },
        ],
      });

      const described = (await doc.schema()).tables.find(({ id }) => id === created.result.tableId);

      expect(described?.fields.map((field) => Object.keys(field).toSorted())).toEqual([
        ["fieldType", "id", "label", "name"],
        ["fieldType", "id", "label", "name"],
        ["fieldType", "id", "label", "name"],
        ["fieldType", "id", "label", "name"],
        ["fieldType", "id", "label", "name", "targetTableId"],
      ]);
      expect(described?.fields[4]).toMatchObject({ targetTableId: projects.tableId });
    });
  });

  test("writing a Link changes the Version of the holding Record only", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        picksArb,
        picksArb,
        async (count, first, second) => {
          await withTasks(count, async ({ doc, tasks, projects, others }) => {
            const projectsTable = await doc.table(
              (await doc.schema()).tables[0]?.id ?? tableId.parse(1),
            );
            const versionsOf = async () => ({
              projects: await sequentially(
                projects,
                async (id) => (await projectsTable.read(id)).version,
              ),
              tasks: await sequentially(others, async (id) => (await tasks.read(id)).version),
            });
            const [holder] = others;
            if (holder === undefined) throw new Error("a task");
            const before = await versionsOf();

            const created = await tasks.apply({
              type: "createRecord",
              values: { projects: linksOf(projects, first) },
            });
            const updated = await tasks.apply({
              type: "updateRecord",
              recordId: holder,
              expectedVersion: (await tasks.read(holder)).version,
              values: { projects: linksOf(projects, second) },
            });

            expect((await tasks.read(created.result.recordId)).version).toBe(
              created.result.version,
            );
            expect(await versionsOf()).toEqual({
              projects: before.projects,
              tasks: [updated.result.version, ...before.tasks.slice(1)],
            });
          });
        },
      ),
    );
  });

  test("renaming either Table or the Link Field keeps every Link", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 5 }),
        picksArb,
        fc.subarray(["projects", "tasks", "field"] as const, { minLength: 1 }),
        async (count, picks, renamed) => {
          await withTasks(count, async ({ doc, tasks, projects }) => {
            const { recordId: id } = (
              await tasks.apply({
                type: "createRecord",
                values: { projects: linksOf(projects, picks) },
              })
            ).result;
            const [projectsTable, tasksTable] = (await doc.schema()).tables;
            const link = tasksTable?.fields[1];
            if (projectsTable === undefined || tasksTable === undefined || link === undefined) {
              throw new Error("projects, tasks and the Link Field are described");
            }

            for (const which of renamed) {
              if (which === "projects") {
                await doc.apply({
                  type: "renameTable",
                  tableId: projectsTable.id,
                  name: "folders",
                });
              } else if (which === "tasks") {
                await doc.apply({ type: "renameTable", tableId: tasksTable.id, name: "todos" });
              } else {
                await doc.apply({
                  type: "renameField",
                  fieldId: link.id,
                  name: "folders",
                  label: "F",
                });
              }
            }

            const read = await (await doc.table(tasksTable.id)).read(id);
            expect(read[renamed.includes("field") ? "folders" : "projects"]).toEqual(
              linksOf(projects, picks),
            );
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("recordSchema() describes a Link Value: a list of recordIds or null, read as a list", async () => {
    await withTasks(2, async ({ tasks, projects }) => {
      const schema = (await tasks.recordSchema()).omit({ id: true, version: true }).partial();

      expect(schema.parse({ projects: null })).toEqual({ projects: [] });
      expect(schema.parse({ projects })).toEqual({ projects });
      expect(schema.safeParse({ projects: [...projects, ...projects] }).success).toBe(false);
      expect(schema.safeParse({ projects: projects[0] }).success).toBe(false);
    });
  });
});

describe("Link Fields and soft delete", () => {
  test("deleting a Link Field or its Table keeps every invariant, before and after prune", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), picksArb, async (wholeTable, picks) => {
        await withTasks(3, async ({ doc, tasks, projects }) => {
          await tasks.apply({
            type: "createRecord",
            values: { projects: linksOf(projects, picks) },
          });
          const holder = (await doc.schema()).tables[1];
          const link = holder?.fields[1];
          if (holder === undefined || link === undefined) throw new Error("tasks is described");

          if (wholeTable) await doc.apply({ type: "deleteTable", tableId: holder.id });
          else await doc.apply({ type: "deleteField", fieldId: link.id });
          expect(await doc.checkInvariants()).toEqual([]);
          await doc.prune({ keepLast: 0 });

          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

const corruptedLinks = async (...corruption: string[]) =>
  (
    await corruptDocument(projectsTable, corruption, async (doc, { tableId: projects }) => {
      await doc.apply({
        type: "addField",
        tableId: projects,
        name: "parents",
        label: "Parents",
        fieldType: "link",
        targetTableId: projects,
      });
      const table = untyped(await doc.table(projects));
      await table.apply({ type: "createRecord", values: {} });
      await table.apply({ type: "createRecord", values: { parents: [1] } });
    })
  ).violations;

describe("checkInvariants() detects a broken link table", () => {
  test("a missing link table", async () => {
    expect(await corruptedLinks(`DROP TABLE _link_2`)).toEqual<unknown>([
      { invariant: "link", problem: "missingTable", fieldId: 2, table: "_link_2" },
    ]);
  });

  test("a link table with an extra Column", async () => {
    expect(await corruptedLinks(`ALTER TABLE _link_2 ADD COLUMN extra`)).toEqual<unknown>([
      { invariant: "link", problem: "extraColumn", fieldId: 2, table: "_link_2", column: "extra" },
    ]);
  });

  test("a link table no Link Field owns", async () => {
    expect(
      await corruptedLinks(`CREATE TABLE _link_9 (record_id, target_id, position)`),
    ).toEqual<unknown>([{ invariant: "link", problem: "extraTable", table: "_link_9" }]);
  });

  test("a Link to a missing Record", async () => {
    expect(await corruptedLinks(`UPDATE _link_2 SET target_id = 7`)).toEqual<unknown>([
      { invariant: "link", problem: "missingTarget", fieldId: 2, recordId: 2, targetId: 7 },
    ]);
  });

  test("a live Link Field whose target Table is not live", async () => {
    expect(
      await corruptedLinks(`UPDATE _fields SET target_table_id = 9 WHERE id = 2`),
    ).toEqual<unknown>([
      { invariant: "link", problem: "missingTargetTable", fieldId: 2, targetTableId: 9 },
    ]);
  });

  test("a Link held by a missing Record", async () => {
    expect(await corruptedLinks(`UPDATE _link_2 SET record_id = 7`)).toEqual<unknown>([
      { invariant: "link", problem: "missingRecord", fieldId: 2, recordId: 7 },
    ]);
  });

  test("a Link Field holding the same Record twice", async () => {
    expect(
      await corruptedLinks(
        `CREATE TABLE copy AS SELECT * FROM _link_2`,
        `DROP TABLE _link_2`,
        `CREATE TABLE _link_2 (record_id, target_id, position)`,
        `INSERT INTO _link_2 SELECT record_id, target_id, position FROM copy`,
        `INSERT INTO _link_2 SELECT record_id, target_id, position + 1 FROM copy`,
        `DROP TABLE copy`,
      ),
    ).toEqual<unknown>([
      { invariant: "link", problem: "duplicate", fieldId: 2, recordId: 2, targetId: 1 },
    ]);
  });
});
