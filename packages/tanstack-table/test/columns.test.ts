import { describe, expect, test } from "bun:test";

import { engineOperators, operators, type RecordOf } from "@tablecore/schema";
import { createTable, getCoreRowModel } from "@tanstack/table-core";

import { columnsOf, gridOptionsOf } from "../src/index.ts";
import { withTasks } from "./support.ts";

const gridOf = (columns: ReturnType<typeof columnsOf>, data: RecordOf[]) =>
  createTable<RecordOf>({
    columns,
    data,
    state: {},
    onStateChange: () => {},
    renderFallbackValue: null,
    getCoreRowModel: getCoreRowModel(),
  });

describe("columns follow the Table's Metadata", () => {
  test("one column per live Field in Metadata order, then id, created_at and updated_at", async () => {
    await withTasks(({ meta }) => {
      const columns = columnsOf(meta).map(({ id, header, meta: columnMeta }) => ({
        id,
        header,
        meta: columnMeta,
      }));
      expect(columns).toEqual([
        {
          id: "title",
          header: "Title",
          meta: { fieldType: "text", operators: ["eq", "contains", "isEmpty"] },
        },
        {
          id: "estimate",
          header: "Estimate",
          meta: { fieldType: "number", operators: ["eq", "lt", "lte", "gt", "gte"] },
        },
        { id: "done", header: "Done", meta: { fieldType: "checkbox", operators: ["eq"] } },
        {
          id: "due",
          header: "Due date",
          meta: { fieldType: "date", operators: ["eq", "before", "after"] },
        },
        {
          id: "site",
          header: "Web site",
          meta: { fieldType: "url", operators: ["eq", "contains", "isEmpty"] },
        },
        {
          id: "mail",
          header: "E-mail",
          meta: { fieldType: "email", operators: ["eq", "contains", "isEmpty"] },
        },
        {
          id: "parent",
          header: "Parent",
          meta: { fieldType: "link", operators: ["includes", "isEmpty"] },
        },
        { id: "id", header: "id", meta: { fieldType: "id", operators: ["in"] } },
        {
          id: "created_at",
          header: "created_at",
          meta: { fieldType: "created_at", operators: ["eq", "before", "after"] },
        },
        {
          id: "updated_at",
          header: "updated_at",
          meta: { fieldType: "updated_at", operators: ["eq", "before", "after"] },
        },
      ]);
      for (const { meta: columnMeta } of columnsOf(meta)) {
        const type = columnMeta?.fieldType;
        const expected =
          type === "id" || type === "created_at" || type === "updated_at"
            ? engineOperators[type]
            : type === undefined
              ? {}
              : operators[type];
        expect<readonly string[] | undefined>(columnMeta?.operators).toEqual(Object.keys(expected));
      }
    });
  });

  test("a deleted Field has no column and a renamed one follows its new Name and Label", async () => {
    await withTasks(async ({ doc, meta }) => {
      const [title, estimate] = meta.fields;
      if (title === undefined || estimate === undefined) throw new Error("tasks has Fields");
      await doc.apply({ type: "deleteField", fieldId: title.id });
      await doc.apply({ type: "renameField", fieldId: estimate.id, name: "cost", label: "Cost" });
      const { tables } = await doc.schema();
      const changed = tables.find(({ id }) => id === meta.id);
      if (changed === undefined) throw new Error("tasks is described");
      const columns = columnsOf(changed);
      expect(columns.map(({ id }) => id)).toEqual([
        "cost",
        "done",
        "due",
        "site",
        "mail",
        "parent",
        "id",
        "created_at",
        "updated_at",
      ]);
      expect(columns[0]?.header).toBe("Cost");
    });
  });

  test("a Link cannot be sorted, every other column can, and every column can be filtered", async () => {
    await withTasks(({ meta }) => {
      const grid = gridOf(columnsOf(meta), []);
      expect(
        Object.fromEntries(grid.getAllLeafColumns().map((c) => [c.id, c.getCanSort()])),
      ).toEqual({
        title: true,
        estimate: true,
        done: true,
        due: true,
        site: true,
        mail: true,
        parent: false,
        id: true,
        created_at: true,
        updated_at: true,
      });
      expect(grid.getAllLeafColumns().every((c) => c.getCanFilter())).toBe(true);
    });
  });

  test("a cell holds the Record's Value, a missing Value as undefined and a Link as its RecordIds", async () => {
    await withTasks(async ({ tasks, meta }) => {
      const { result: first } = await tasks.apply({ type: "createRecord", values: { title: "a" } });
      const { result: second } = await tasks.apply({
        type: "createRecord",
        values: { estimate: 0, done: false, parent: [first.recordId] },
      });
      const records = [await tasks.read(first.recordId), await tasks.read(second.recordId)];
      const grid = gridOf(columnsOf(meta), records);
      const cells = grid
        .getRowModel()
        .rows.map((row) =>
          Object.fromEntries(row.getAllCells().map((c) => [c.column.id, c.getValue()])),
        );
      expect(cells).toEqual([
        {
          title: "a",
          estimate: undefined,
          done: undefined,
          due: undefined,
          site: undefined,
          mail: undefined,
          parent: [],
          id: first.recordId,
          created_at: records[0]?.created_at,
          updated_at: records[0]?.updated_at,
        },
        {
          title: undefined,
          estimate: 0,
          done: false,
          due: undefined,
          site: undefined,
          mail: undefined,
          parent: [first.recordId],
          id: second.recordId,
          created_at: records[1]?.created_at,
          updated_at: records[1]?.updated_at,
        },
      ]);
    });
  });

  test("an empty filter value removes the filter, any other keeps it", async () => {
    await withTasks(({ meta }) => {
      const grid = gridOf(columnsOf(meta), []);
      const removes = (id: string, value: unknown) =>
        grid.getColumn(id)?.getFilterFn()?.autoRemove?.(value);
      expect(removes("title", "")).toBe(true);
      expect(removes("estimate", [undefined, undefined])).toBe(true);
      expect(removes("due", [])).toBe(true);
      expect(removes("title", "a")).toBe(false);
      expect(removes("estimate", [undefined, 1])).toBe(false);
      expect(removes("done", false)).toBe(false);
      expect(removes("parent", [{ op: "isEmpty" }])).toBe(false);
      expect(removes("estimate", "not a range")).toBe(false);
    });
  });
});

describe("grid options from a Query result", () => {
  test("rows are the Records with their ids, the count is the Query's and every manual mode is on", async () => {
    await withTasks(async ({ tasks, meta }) => {
      for (const title of ["b", "a", "c"]) {
        await tasks.apply({ type: "createRecord", values: { title } });
      }
      const result = await tasks.query({
        sort: [{ field: "title" }],
        page: { index: 0, size: 2 },
      });
      const options = gridOptionsOf(meta, result);
      expect(options).toMatchObject({
        data: result.records,
        rowCount: 3,
        manualFiltering: true,
        manualSorting: true,
        manualPagination: true,
      });
      expect(options.columns.map(({ id }) => id)).toEqual(columnsOf(meta).map(({ id }) => id));
      expect(result.records.map(options.getRowId)).toEqual(["2", "1"]);
    });
  });
});
