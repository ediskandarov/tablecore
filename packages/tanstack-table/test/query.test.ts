import { describe, expect, test } from "bun:test";

import { ConflictError } from "@tablecore/engine";
import { revision as revisionSchema } from "@tablecore/schema";
import type { ColumnFiltersState } from "@tanstack/table-core";
import { z, ZodError } from "zod";

import * as adapter from "../src/index.ts";
import { columnsOf, queryOf } from "../src/index.ts";
import { described, features, issuePaths, rejectionOf, untypedGrid, withTasks } from "./support.ts";

const pagination = { pageIndex: 2, pageSize: 25 };

const grid = (state: { sorting?: unknown[]; columnFilters?: unknown[]; pagination?: unknown }) => ({
  sorting: [],
  columnFilters: [],
  pagination,
  ...state,
});

describe("grid state becomes a Query", () => {
  test("sorting, column filters in every form, pagination and the Revision map as documented", async () => {
    await withTasks(({ meta, revision }) => {
      const state = {
        sorting: [
          { id: "due", desc: true },
          { id: "title", desc: false },
        ],
        columnFilters: [
          { id: "title", value: "Ab" },
          { id: "estimate", value: [1, 5] },
          { id: "done", value: false },
          { id: "site", value: [{ op: "isEmpty" }, { op: "eq", value: "https://a.io" }] },
          { id: "id", value: [{ op: "in", value: [1, 2] }] },
        ],
        pagination,
        columnVisibility: { id: false },
      };
      expect<unknown>(queryOf(meta, state, revision)).toEqual({
        filter: [
          { field: "title", op: "contains", value: "Ab" },
          { field: "estimate", op: "gte", value: 1 },
          { field: "estimate", op: "lte", value: 5 },
          { field: "done", op: "eq", value: false },
          { field: "site", op: "isEmpty" },
          { field: "site", op: "eq", value: "https://a.io" },
          { field: "id", op: "in", value: [1, 2] },
        ],
        sort: [
          { field: "due", desc: true },
          { field: "title", desc: false },
        ],
        page: { index: 2, size: 25 },
        expectedRevision: revision,
      });
    });
  });

  test("an open end of a range, an empty text and an empty list give no condition", async () => {
    await withTasks(({ meta, revision }) => {
      const filterOf = (columnFilters: ColumnFiltersState) =>
        queryOf(meta, { sorting: [], columnFilters, pagination }, revision).filter;
      expect(filterOf([{ id: "estimate", value: [undefined, 5] }])).toEqual([
        { field: "estimate", op: "lte", value: 5 },
      ]);
      expect(filterOf([{ id: "estimate", value: [-1, undefined] }])).toEqual([
        { field: "estimate", op: "gte", value: -1 },
      ]);
      expect(
        filterOf([
          { id: "estimate", value: [undefined, undefined] },
          { id: "title", value: "" },
          { id: "due", value: [] },
          { id: "done", value: [] },
        ]),
      ).toEqual([]);
    });
  });
});

const rejected: [string, unknown, (string | number)[][]][] = [
  ["not an object", 42, [[]]],
  ["no pagination", { sorting: [], columnFilters: [] }, [["pagination"]]],
  [
    "an unknown sort column",
    grid({ sorting: [{ id: "titel", desc: false }] }),
    [["sorting", 0, "id"]],
  ],
  ["a Link in sorting", grid({ sorting: [{ id: "parent", desc: false }] }), [["sorting", 0, "id"]]],
  [
    "version in sorting",
    grid({ sorting: [{ id: "version", desc: false }] }),
    [["sorting", 0, "id"]],
  ],
  [
    "a column sorted twice",
    grid({
      sorting: [
        { id: "title", desc: false },
        { id: "done", desc: false },
        { id: "title", desc: true },
      ],
    }),
    [["sorting", 2, "id"]],
  ],
  [
    "desc not a boolean",
    grid({ sorting: [{ id: "title", desc: "yes" }] }),
    [["sorting", 0, "desc"]],
  ],
  [
    "an unknown key in a sort",
    grid({ sorting: [{ id: "title", desc: false, x: 1 }] }),
    [["sorting", 0]],
  ],
  [
    "an unknown filter column",
    grid({ columnFilters: [{ id: "titel", value: "a" }] }),
    [["columnFilters", 0, "id"]],
  ],
  [
    "version in a filter",
    grid({ columnFilters: [{ id: "version", value: [] }] }),
    [["columnFilters", 0, "id"]],
  ],
  [
    "a column filtered twice",
    grid({
      columnFilters: [
        { id: "title", value: "a" },
        { id: "title", value: "b" },
      ],
    }),
    [["columnFilters", 1, "id"]],
  ],
  [
    "a number for a text column",
    grid({
      columnFilters: [
        { id: "done", value: true },
        { id: "title", value: 1 },
      ],
    }),
    [["columnFilters", 1, "value"]],
  ],
  ["no filter value", grid({ columnFilters: [{ id: "title" }] }), [["columnFilters", 0, "value"]]],
  [
    "text for a range",
    grid({ columnFilters: [{ id: "estimate", value: "1" }] }),
    [["columnFilters", 0, "value"]],
  ],
  [
    "text in a range",
    grid({ columnFilters: [{ id: "estimate", value: ["1", undefined] }] }),
    [["columnFilters", 0, "value"]],
  ],
  [
    "an infinite end of a range",
    grid({ columnFilters: [{ id: "estimate", value: [Infinity, undefined] }] }),
    [["columnFilters", 0, "value"]],
  ],
  [
    "a range of three",
    grid({ columnFilters: [{ id: "estimate", value: [1, 2, 3] }] }),
    [["columnFilters", 0, "value"]],
  ],
  [
    "null as an end",
    grid({ columnFilters: [{ id: "estimate", value: [null, 2] }] }),
    [["columnFilters", 0, "value"]],
  ],
  [
    "a number for a checkbox",
    grid({ columnFilters: [{ id: "done", value: 1 }] }),
    [["columnFilters", 0, "value"]],
  ],
  [
    "a plain string for a date",
    grid({ columnFilters: [{ id: "due", value: "2026-01-01" }] }),
    [["columnFilters", 0, "value"]],
  ],
  [
    "a lone surrogate to search for",
    grid({ columnFilters: [{ id: "title", value: "\ud800" }] }),
    [["columnFilters", 0, "value"]],
  ],
  [
    "an operator the column lacks",
    grid({ columnFilters: [{ id: "estimate", value: [{ op: "contains", value: "1" }] }] }),
    [["columnFilters", 0, "value", 0, "op"]],
  ],
  [
    "a wrong Value in a later condition",
    grid({
      columnFilters: [
        {
          id: "estimate",
          value: [
            { op: "gte", value: 1 },
            { op: "lt", value: "9" },
          ],
        },
      ],
    }),
    [["columnFilters", 0, "value", 1, "value"]],
  ],
  [
    "no day",
    grid({ columnFilters: [{ id: "due", value: [{ op: "before", value: "2026-02-30" }] }] }),
    [["columnFilters", 0, "value", 0, "value"]],
  ],
  [
    "a date for a Timestamp",
    grid({ columnFilters: [{ id: "created_at", value: [{ op: "after", value: "2026-01-01" }] }] }),
    [["columnFilters", 0, "value", 0, "value"]],
  ],
  [
    "contains with no text",
    grid({ columnFilters: [{ id: "title", value: [{ op: "contains", value: "" }] }] }),
    [["columnFilters", 0, "value", 0, "value"]],
  ],
  [
    "isEmpty with a Value",
    grid({ columnFilters: [{ id: "parent", value: [{ op: "isEmpty", value: [] }] }] }),
    [["columnFilters", 0, "value", 0, "value"]],
  ],
  [
    "eq with no Value",
    grid({ columnFilters: [{ id: "due", value: [{ op: "eq" }] }] }),
    [["columnFilters", 0, "value", 0, "value"]],
  ],
  [
    "an unknown key in a condition",
    grid({ columnFilters: [{ id: "due", value: [{ op: "isEmpty", field: "title" }] }] }),
    [["columnFilters", 0, "value", 0]],
  ],
  [
    "an id that is no RecordId",
    grid({ columnFilters: [{ id: "id", value: [{ op: "in", value: [0] }] }] }),
    [["columnFilters", 0, "value", 0, "value", 0]],
  ],
  [
    "a negative page index",
    grid({ pagination: { pageIndex: -1, pageSize: 10 } }),
    [["pagination", "pageIndex"]],
  ],
  [
    "a fractional page index",
    grid({ pagination: { pageIndex: 0.5, pageSize: 10 } }),
    [["pagination", "pageIndex"]],
  ],
  [
    "an empty page",
    grid({ pagination: { pageIndex: 0, pageSize: 0 } }),
    [["pagination", "pageSize"]],
  ],
  [
    "a page over 500",
    grid({ pagination: { pageIndex: 0, pageSize: 501 } }),
    [["pagination", "pageSize"]],
  ],
];

const distinct = (paths: unknown) =>
  z
    .array(z.array(z.union([z.string(), z.number()])))
    .parse(paths)
    .filter((path, index, all) => all.findIndex((p) => p.join() === path.join()) === index);

describe("an invalid grid state is a ZodError whose path points into the grid state", () => {
  test.each(rejected)("%s", async (_, state, paths) => {
    await withTasks(async ({ meta, revision }) => {
      const error = await rejectionOf(() => untypedGrid(adapter).queryOf(meta, state, revision));
      expect(error).toBeInstanceOf(ZodError);
      expect(distinct(issuePaths(error))).toEqual(paths);
    });
  });

  test("a column's filterFn refuses the same filter values at the same paths", async () => {
    await withTasks(async ({ meta }) => {
      const resolverOf = (id: string) => {
        const filterFn = columnsOf(features, meta).find((column) => column.id === id)?.filterFn;
        if (typeof filterFn !== "function") throw new Error("a column has its own filterFn");
        return filterFn.resolveFilterValue;
      };
      const filtered = z.object({
        columnFilters: z.array(z.object({ id: z.string(), value: z.unknown().optional() })),
      });
      for (const [, state, [path]] of rejected) {
        if (path?.[0] !== "columnFilters" || path[2] !== "value") continue;
        const filter = filtered.parse(state).columnFilters[Number(path[1])];
        if (filter === undefined) throw new Error("the path names a column filter");
        const error = await rejectionOf(() => resolverOf(filter.id)?.(filter.value));
        expect(error).toBeInstanceOf(ZodError);
        expect(distinct(issuePaths(error))).toEqual([path.slice(3)]);
      }
    });
  });
});

describe("a Query states the Revision its columns were built from", () => {
  test("a Query built before a schema change is refused with a ConflictError", async () => {
    await withTasks(async ({ doc, tasks, meta, revision }) => {
      const state = { sorting: [{ id: "title", desc: false }], columnFilters: [], pagination };
      const query = queryOf(meta, state, revision);
      expect(await tasks.query(query)).toMatchObject({ rowCount: 0, revision });
      const [title] = meta.fields;
      if (title === undefined) throw new Error("tasks has Fields");
      const renamed = await doc.apply({ type: "renameField", fieldId: title.id, label: "Name" });
      const error = await rejectionOf(() => tasks.query(query));
      expect(error).toBeInstanceOf(ConflictError);
      expect(error instanceof ConflictError && error.conflict).toEqual({
        reason: "revision",
        revision: renamed.revision,
      });
      const fresh = await described(doc, "tasks");
      expect(await tasks.query(queryOf(fresh.meta, state, fresh.revision))).toMatchObject({
        revision: revisionSchema.parse(renamed.revision),
      });
    });
  });
});
