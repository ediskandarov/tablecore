import { type Document, openDocument, type Table } from "@tablecore/engine";
import type { RecordOf, Revision, TableMetadata } from "@tablecore/schema";
import {
  columnFilteringFeature,
  constructTable,
  createFilteredRowModel,
  createPaginatedRowModel,
  createSortedRowModel,
  rowPaginationFeature,
  rowSortingFeature,
  tableFeatures,
  type TableOptions,
} from "@tanstack/table-core";
import { storeReactivityBindings } from "@tanstack/table-core/store-reactivity-bindings";
import { ZodError } from "zod";

import { columnsOf, gridOptionsOf, type GridState, queryOf } from "../src/index.ts";

export const testClock = () => Date.parse("2026-01-02T03:04:05.678Z");

export const sequentially = async <T, R>(
  items: Iterable<T>,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = [];
  for (const [index, item] of [...items].entries()) results.push(await run(item, index));
  return results;
};

export const withDocument = async <T>(
  run: (doc: Document) => Promise<T> | T,
  clock: () => number = testClock,
) => {
  const doc = await openDocument(":memory:", { clock });
  try {
    return await run(doc);
  } finally {
    await doc.close();
  }
};

export const described = async (doc: Document, name: string) => {
  const { revision, tables } = await doc.schema();
  const table = tables.find((t) => t.name === name);
  if (table === undefined) throw new Error(`${name} is described`);
  return { meta: table, revision };
};

export const issuePaths = (error: unknown) =>
  error instanceof ZodError ? error.issues.map((issue) => issue.path) : error;

export const rejectionOf = async (attempt: () => unknown) => {
  try {
    await attempt();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
};

export const untyped = (target: { apply(op: unknown): Promise<unknown> }) => target;

export const untypedGrid = (target: {
  queryOf(table: TableMetadata, state: unknown, revision: Revision): unknown;
  updateOf(table: TableMetadata, record: unknown, columnId: string, value: unknown): unknown;
}) => target;

export const features = tableFeatures({
  coreReactivityFeature: storeReactivityBindings(),
  columnFilteringFeature,
  rowSortingFeature,
  rowPaginationFeature,
  filteredRowModel: createFilteredRowModel(),
  sortedRowModel: createSortedRowModel(),
  paginatedRowModel: createPaginatedRowModel(),
});

type GridOptions = Pick<
  TableOptions<typeof features, RecordOf>,
  | "columns"
  | "data"
  | "getRowId"
  | "rowCount"
  | "manualFiltering"
  | "manualSorting"
  | "manualPagination"
>;

const gridOf = (options: GridOptions, state: GridState) => {
  const grid = constructTable({ ...options, features, state, autoResetPageIndex: false });
  const rows = grid.getRowModel().rows;
  return {
    ids: rows.map((row) => row.id),
    records: rows.map((row) => row.original),
    values: rows.map((row) => row.getAllCells().map((cell) => [cell.column.id, cell.getValue()])),
    rowCount: grid.getRowCount(),
  };
};

export const inBrowser = (meta: TableMetadata, records: readonly RecordOf[], state: GridState) =>
  gridOf(
    {
      columns: columnsOf(features, meta),
      data: records.toSorted((a, b) => a.id - b.id),
      getRowId: (record) => String(record.id),
    },
    state,
  );

export const onServer = async (
  table: Table,
  meta: TableMetadata,
  revision: Revision,
  state: GridState,
) =>
  gridOf(
    {
      columns: columnsOf(features, meta),
      ...gridOptionsOf(await table.query(queryOf(meta, state, revision))),
    },
    state,
  );

export const tasksTable = {
  type: "createTable",
  name: "tasks",
  label: "Tasks",
  fields: [
    { name: "title", label: "Title", fieldType: "text" },
    { name: "estimate", label: "Estimate", fieldType: "number" },
    { name: "done", label: "Done", fieldType: "checkbox" },
    { name: "due", label: "Due date", fieldType: "date" },
    { name: "site", label: "Web site", fieldType: "url" },
    { name: "mail", label: "E-mail", fieldType: "email" },
  ],
} as const;

export const withTasks = <T>(
  run: (context: {
    doc: Document;
    tasks: Table;
    meta: TableMetadata;
    revision: Revision;
  }) => Promise<T> | T,
) =>
  withDocument(async (doc) => {
    const { result } = await doc.apply(tasksTable);
    await doc.apply({
      type: "addField",
      tableId: result.tableId,
      name: "parent",
      label: "Parent",
      fieldType: "link",
      targetTableId: result.tableId,
    });
    const { meta, revision } = await described(doc, "tasks");
    return run({ doc, tasks: await doc.table(meta.id), meta, revision });
  });
