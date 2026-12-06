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

import { corruptDocument, rejectionOf, stamped, testClock, untyped } from "./support.ts";

const projectsTable = {
  type: "createTable",
  name: "projects",
  label: "Projects",
  fields: [{ name: "title", label: "Title", fieldType: "text" }],
} as const satisfies CreateTableInput;

const withProjects = (
  run: (doc: Document, projects: { tableId: TableId<typeof projectsTable.fields> }) => void,
) => {
  const doc = openDocument(":memory:", { clock: testClock });
  try {
    run(doc, doc.apply(projectsTable).result);
  } finally {
    doc.close();
  }
};

const createProjects = (
  doc: Document,
  tableId: TableId<typeof projectsTable.fields>,
  count: number,
) =>
  Array.from({ length: count }, (_, i): RecordId => {
    const { result } = doc
      .table(tableId)
      .apply({ type: "createRecord", values: { title: `p${i}` } });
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
  }) => void,
) =>
  withProjects((doc, { tableId }) => {
    const projects = createProjects(doc, tableId, projectCount);
    const created = doc.apply({
      type: "createTable",
      name: "tasks",
      label: "Tasks",
      fields: tasksFields(tableId),
    });
    const tasks = doc.table(created.result.tableId);
    const others = Array.from(
      { length: projectCount + 2 },
      () => tasks.apply({ type: "createRecord", values: {} }).result.recordId,
    );
    run({ doc, tasks, projects, others });
  });

const linksOf = (projects: RecordId[], picks: number[]) => [
  ...new Set(
    picks.flatMap((pick) => projects.slice(pick % projects.length, (pick % projects.length) + 1)),
  ),
];

const picksArb = fc.array(fc.nat(), { maxLength: 6 });

describe("Link Values", () => {
  test("a Link Value reads back in the order written, by createRecord and updateRecord", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }), picksArb, picksArb, (count, first, second) => {
        withTasks(count, ({ doc, tasks, projects }) => {
          const created = tasks.apply({
            type: "createRecord",
            values: { projects: linksOf(projects, first) },
          }).result;
          expect(tasks.read(created.recordId).projects).toEqual(linksOf(projects, first));

          const updated = tasks.apply({
            type: "updateRecord",
            recordId: created.recordId,
            expectedVersion: created.version,
            values: { projects: linksOf(projects, second) },
          }).result;

          expect(tasks.read(created.recordId)).toEqual({
            id: created.recordId,
            version: updated.version,
            ...stamped,
            title: null,
            projects: linksOf(projects, second),
          });
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("null and no Links read as [], never null", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }), picksArb, (count, picks) => {
        withTasks(count, ({ doc, tasks, projects }) => {
          const unwritten = tasks.apply({ type: "createRecord", values: {} }).result;
          const cleared = tasks.apply({ type: "createRecord", values: { projects: null } }).result;
          const linked = tasks.apply({
            type: "createRecord",
            values: { projects: linksOf(projects, picks) },
          }).result;
          tasks.apply({
            type: "updateRecord",
            recordId: linked.recordId,
            expectedVersion: linked.version,
            values: { projects: null },
          });

          expect(tasks.read(unwritten.recordId).projects).toEqual([]);
          expect(tasks.read(cleared.recordId).projects).toEqual([]);
          expect(tasks.read(linked.recordId).projects).toEqual([]);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("a Link Value with a duplicate is rejected at the duplicate and changes nothing", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        picksArb,
        fc.nat(),
        fc.nat(),
        (count, picks, duplicated, at) => {
          withTasks(count, ({ doc, tasks, projects }) => {
            const before = linksOf(projects, picks);
            const created = tasks.apply({
              type: "createRecord",
              values: { projects: before },
            }).result;
            const unique = linksOf(projects, [...picks, duplicated]);
            const copy = unique[duplicated % unique.length];
            if (copy === undefined) throw new Error("a Link to duplicate");
            const original = unique.indexOf(copy);
            const index = (at % unique.length) + 1;
            const withDuplicate = unique.toSpliced(index, 0, copy);
            const later = original < index ? index : original + 1;

            const error = rejectionOf(() =>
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
            expect(tasks.read(created.recordId)).toEqual({
              id: created.recordId,
              version: created.version,
              ...stamped,
              title: null,
              projects: before,
            });
            expect(doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("a recordId that is not a live Record of the target Table is rejected naming the Field and position, and changes nothing", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        picksArb,
        picksArb,
        fc.boolean(),
        (count, before, picks, foreign) => {
          withTasks(count, ({ doc, tasks, projects, others }) => {
            const created = tasks.apply({
              type: "createRecord",
              values: { projects: linksOf(projects, before) },
            }).result;
            const read = tasks.read(created.recordId);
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
              const schema = doc.schema();
              const error = rejectionOf(write);

              expect(error).toBeInstanceOf(UnknownIdError);
              expect(error).toMatchObject({
                kind: "record",
                id: missing,
                path: ["values", "projects", index],
              });
              expect(doc.schema()).toEqual(schema);
              expect(tasks.read(created.recordId)).toEqual(read);
            }
            expect(doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("a Link Value that is not a list of recordIds is rejected with a ZodError at the Field", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: 1, max: 3 }),
          fc.constantFrom("1", true, {}, [0], [-1], [1.5], ["1"], [null]),
        ),
        (bad) => {
          withTasks(3, ({ doc, tasks }) => {
            const error = rejectionOf(() =>
              untyped(tasks).apply({ type: "createRecord", values: { projects: bad } }),
            );

            expect(error).toBeInstanceOf(ZodError);
            expect(
              error instanceof ZodError &&
                error.issues.every(({ path }) => path[0] === "values" && path[1] === "projects"),
            ).toBe(true);
            expect(doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });
});

describe("Link Fields", () => {
  test("addField adds a Link Field that schema() shows with its targetTableId", () => {
    withProjects((doc, projects) => {
      const tasks = doc.apply({ type: "createTable", name: "tasks", label: "Tasks", fields: [] });
      const { result } = doc.apply({
        type: "addField",
        tableId: tasks.result.tableId,
        name: "projects",
        label: "Projects",
        fieldType: "link",
        targetTableId: projects.tableId,
      });

      expect(doc.schema().tables[1]?.fields).toEqual<unknown>([
        {
          id: result.fieldId,
          name: "projects",
          label: "Projects",
          fieldType: "link",
          targetTableId: projects.tableId,
        },
      ]);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("a Link Value written with createRecord reads back in the order written", () => {
    withProjects((doc, projects) => {
      const [first, second, third] = createProjects(doc, projects.tableId, 3);
      const created = doc.apply({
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
      const tasks = doc.table(created.result.tableId);
      const links = [third, first, second].filter((id) => id !== undefined);

      const { result } = tasks.apply({ type: "createRecord", values: { projects: links } });

      expect(tasks.read(result.recordId)).toEqual({
        id: result.recordId,
        version: result.version,
        ...stamped,
        projects: links,
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("createTable and addField reject a Link to a Table that does not exist, and change nothing", () => {
    fc.assert(
      fc.property(fc.boolean(), fc.boolean(), (deleted, viaAddField) => {
        withProjects((doc, projects) => {
          const holder = doc.apply({
            type: "createTable",
            name: "tasks",
            label: "Tasks",
            fields: [],
          }).result.tableId;
          const missing = deleted ? projects.tableId : tableId.parse(holder + 1);
          if (deleted) doc.apply({ type: "deleteTable", tableId: projects.tableId });
          const schema = doc.schema();
          const link = {
            name: "parent",
            label: "Parent",
            fieldType: "link",
            targetTableId: missing,
          } as const;

          const error = rejectionOf(() =>
            viaAddField
              ? doc.apply({ type: "addField", tableId: holder, ...link })
              : doc.apply({ type: "createTable", name: "other", label: "Other", fields: [link] }),
          );

          expect(error).toBeInstanceOf(UnknownIdError);
          expect(error).toMatchObject({
            kind: "table",
            id: missing,
            path: viaAddField ? ["targetTableId"] : ["fields", 0, "targetTableId"],
          });
          expect(doc.schema()).toEqual(schema);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("createTable rejects a Link to the Table it creates", () => {
    withProjects((doc, projects) => {
      const next = tableId.parse(projects.tableId + 1);

      const error = rejectionOf(() =>
        doc.apply({
          type: "createTable",
          name: "tasks",
          label: "Tasks",
          fields: [{ name: "parent", label: "Parent", fieldType: "link", targetTableId: next }],
        }),
      );

      expect(error).toMatchObject({ kind: "table", id: next });
      expect(doc.schema().tables.map(({ name }) => name)).toEqual<string[]>(["projects"]);
    });
  });

  test("a Link of a Table to itself, added with addField, holds Records of that Table", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }), picksArb, (count, picks) => {
        withProjects((doc, projects) => {
          const ids = createProjects(doc, projects.tableId, count);
          doc.apply({
            type: "addField",
            tableId: projects.tableId,
            name: "parents",
            label: "Parents",
            fieldType: "link",
            targetTableId: projects.tableId,
          });
          const table = doc.table(doc.schema().tables[0]?.id ?? projects.tableId);
          const [first] = ids;
          if (first === undefined) throw new Error("a project");
          const read = table.read(first);

          table.apply({
            type: "updateRecord",
            recordId: first,
            expectedVersion: read.version,
            values: { parents: linksOf(ids, picks) },
          });

          expect(table.read(first)["parents"]).toEqual(linksOf(ids, picks));
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("schema() shows targetTableId on Link Fields only", () => {
    withProjects((doc, projects) => {
      const created = doc.apply({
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

      const described = doc.schema().tables.find(({ id }) => id === created.result.tableId);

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

  test("writing a Link changes the Version of the holding Record only", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 5 }), picksArb, picksArb, (count, first, second) => {
        withTasks(count, ({ doc, tasks, projects, others }) => {
          const projectsTable = doc.table(doc.schema().tables[0]?.id ?? tableId.parse(1));
          const versionsOf = () => ({
            projects: projects.map((id) => projectsTable.read(id).version),
            tasks: others.map((id) => tasks.read(id).version),
          });
          const [holder] = others;
          if (holder === undefined) throw new Error("a task");
          const before = versionsOf();

          const created = tasks.apply({
            type: "createRecord",
            values: { projects: linksOf(projects, first) },
          });
          const updated = tasks.apply({
            type: "updateRecord",
            recordId: holder,
            expectedVersion: tasks.read(holder).version,
            values: { projects: linksOf(projects, second) },
          });

          expect(tasks.read(created.result.recordId).version).toBe(created.result.version);
          expect(versionsOf()).toEqual({
            projects: before.projects,
            tasks: [updated.result.version, ...before.tasks.slice(1)],
          });
        });
      }),
    );
  });

  test("renaming either Table or the Link Field keeps every Link", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 5 }),
        picksArb,
        fc.subarray(["projects", "tasks", "field"] as const, { minLength: 1 }),
        (count, picks, renamed) => {
          withTasks(count, ({ doc, tasks, projects }) => {
            const { recordId: id } = tasks.apply({
              type: "createRecord",
              values: { projects: linksOf(projects, picks) },
            }).result;
            const [projectsTable, tasksTable] = doc.schema().tables;
            const link = tasksTable?.fields[1];
            if (projectsTable === undefined || tasksTable === undefined || link === undefined) {
              throw new Error("projects, tasks and the Link Field are described");
            }

            for (const which of renamed) {
              if (which === "projects") {
                doc.apply({ type: "renameTable", tableId: projectsTable.id, name: "folders" });
              } else if (which === "tasks") {
                doc.apply({ type: "renameTable", tableId: tasksTable.id, name: "todos" });
              } else {
                doc.apply({ type: "renameField", fieldId: link.id, name: "folders", label: "F" });
              }
            }

            const read = doc.table(tasksTable.id).read(id);
            expect(read[renamed.includes("field") ? "folders" : "projects"]).toEqual(
              linksOf(projects, picks),
            );
            expect(doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("recordSchema() describes a Link Value: a list of recordIds or null, read as a list", () => {
    withTasks(2, ({ tasks, projects }) => {
      const schema = tasks.recordSchema().omit({ id: true, version: true }).partial();

      expect(schema.parse({ projects: null })).toEqual({ projects: [] });
      expect(schema.parse({ projects })).toEqual({ projects });
      expect(schema.safeParse({ projects: [...projects, ...projects] }).success).toBe(false);
      expect(schema.safeParse({ projects: projects[0] }).success).toBe(false);
    });
  });
});

describe("Link Fields and soft delete", () => {
  test("deleting a Link Field or its Table keeps every invariant, before and after prune", () => {
    fc.assert(
      fc.property(fc.boolean(), picksArb, (wholeTable, picks) => {
        withTasks(3, ({ doc, tasks, projects }) => {
          tasks.apply({ type: "createRecord", values: { projects: linksOf(projects, picks) } });
          const holder = doc.schema().tables[1];
          const link = holder?.fields[1];
          if (holder === undefined || link === undefined) throw new Error("tasks is described");

          if (wholeTable) doc.apply({ type: "deleteTable", tableId: holder.id });
          else doc.apply({ type: "deleteField", fieldId: link.id });
          expect(doc.checkInvariants()).toEqual([]);
          doc.prune({ keepLast: 0 });

          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

const corruptedLinks = (...corruption: string[]) =>
  corruptDocument(projectsTable, corruption, (doc, { tableId: projects }) => {
    doc.apply({
      type: "addField",
      tableId: projects,
      name: "parents",
      label: "Parents",
      fieldType: "link",
      targetTableId: projects,
    });
    const table = untyped(doc.table(projects));
    table.apply({ type: "createRecord", values: {} });
    table.apply({ type: "createRecord", values: { parents: [1] } });
  }).violations;

describe("checkInvariants() detects a broken link table", () => {
  test("a missing link table", () => {
    expect(corruptedLinks(`DROP TABLE _link_2`)).toEqual<unknown>([
      { invariant: "link", problem: "missingTable", fieldId: 2, table: "_link_2" },
    ]);
  });

  test("a link table with an extra Column", () => {
    expect(corruptedLinks(`ALTER TABLE _link_2 ADD COLUMN extra`)).toEqual<unknown>([
      { invariant: "link", problem: "extraColumn", fieldId: 2, table: "_link_2", column: "extra" },
    ]);
  });

  test("a link table no Link Field owns", () => {
    expect(
      corruptedLinks(`CREATE TABLE _link_9 (record_id, target_id, position)`),
    ).toEqual<unknown>([{ invariant: "link", problem: "extraTable", table: "_link_9" }]);
  });

  test("a Link to a missing Record", () => {
    expect(corruptedLinks(`UPDATE _link_2 SET target_id = 7`)).toEqual<unknown>([
      { invariant: "link", problem: "missingTarget", fieldId: 2, recordId: 2, targetId: 7 },
    ]);
  });

  test("a live Link Field whose target Table is not live", () => {
    expect(corruptedLinks(`UPDATE _fields SET target_table_id = 9 WHERE id = 2`)).toEqual<unknown>([
      { invariant: "link", problem: "missingTargetTable", fieldId: 2, targetTableId: 9 },
    ]);
  });

  test("a Link held by a missing Record", () => {
    expect(corruptedLinks(`UPDATE _link_2 SET record_id = 7`)).toEqual<unknown>([
      { invariant: "link", problem: "missingRecord", fieldId: 2, recordId: 7 },
    ]);
  });

  test("a Link Field holding the same Record twice", () => {
    expect(
      corruptedLinks(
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
