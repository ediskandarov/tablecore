import { describe, expectTypeOf, test } from "bun:test";

import {
  type DeleteRecordInput,
  type DeleteRecordResult,
  type Operator,
  type QueryInput,
  type RecordBatchInput,
  type RecordOf,
  type Revision,
  revision,
  type UpdateRecordInput,
  type UpdateRecordResult,
} from "@tablecore/schema";
import {
  type ColumnDef,
  columnFilteringFeature,
  columnVisibilityFeature,
  constructTable,
  type Row,
  rowSortingFeature,
  tableFeatures,
} from "@tanstack/table-core";
import { storeReactivityBindings } from "@tanstack/table-core/store-reactivity-bindings";

import {
  columnsOf,
  type ColumnType,
  deleteOf,
  gridOptionsOf,
  type GridState,
  queryOf,
  updateOf,
} from "../src/index.ts";
import { described, tasksTable, withDocument } from "./support.ts";

const compileOnly = (_check: () => unknown) => {};

type Fields = typeof tasksTable.fields;

const features = tableFeatures({
  coreReactivityFeature: storeReactivityBindings(),
  columnFilteringFeature,
  rowSortingFeature,
  columnVisibilityFeature,
});

type Features = typeof features;

const state: GridState = {
  sorting: [{ id: "title", desc: true }],
  columnFilters: [{ id: "estimate", value: [1, undefined] }],
  pagination: { pageIndex: 0, pageSize: 10 },
};

describe("adapter types", () => {
  test("rows are RecordOf<F>, queryOf gives what table.query takes, updateOf and deleteOf what table.apply takes", async () => {
    await withDocument(async (doc) => {
      const { result } = await doc.apply(tasksTable);
      const tasks = await doc.table(result.tableId);
      const { meta, revision: current } = await described(doc, "tasks");

      const query = queryOf<Fields>(meta, state, current);
      expectTypeOf(query).toEqualTypeOf<QueryInput<Fields>>();
      expectTypeOf(query).toExtend<Parameters<typeof tasks.query>[0]>();
      const queried = await tasks.query(query);

      const columns = columnsOf<Features, Fields>(features, meta);
      expectTypeOf(columns).toEqualTypeOf<ColumnDef<Features, RecordOf<Fields>>[]>();
      const withActions: ColumnDef<Features, RecordOf<Fields>>[] = [
        ...columns,
        { id: "actions", enableHiding: false },
      ];

      const options = gridOptionsOf(queried);
      expectTypeOf(options.data).toEqualTypeOf<RecordOf<Fields>[]>();
      expectTypeOf(options.rowCount).toEqualTypeOf<number>();
      expectTypeOf(options.manualFiltering).toEqualTypeOf<true>();
      expectTypeOf(options.manualSorting).toEqualTypeOf<true>();
      expectTypeOf(options.manualPagination).toEqualTypeOf<true>();

      const grid = constructTable({ ...options, features, columns: withActions, state });
      expectTypeOf(grid.getRowModel().rows).toEqualTypeOf<Row<Features, RecordOf<Fields>>[]>();
      expectTypeOf(grid.getRowModel().rows[0]?.original.estimate).toEqualTypeOf<
        number | null | undefined
      >();
      const columnMeta = grid.getColumn("title")?.columnDef.meta;
      expectTypeOf(columnMeta?.fieldType).toEqualTypeOf<ColumnType | undefined>();
      expectTypeOf(columnMeta?.operators).toEqualTypeOf<readonly Operator[] | undefined>();

      const { recordId } = (await tasks.apply({ type: "createRecord", values: {} })).result;
      const record = await tasks.read(recordId);
      const edit = updateOf<Fields>(meta, record, "title", "a");
      expectTypeOf(edit).toEqualTypeOf<UpdateRecordInput<Fields>>();
      expectTypeOf((await tasks.apply(edit)).result).toEqualTypeOf<UpdateRecordResult>();

      const anyTable = await doc.table(meta.id);
      const anyQuery = queryOf(meta, state, current);
      expectTypeOf(anyQuery).toEqualTypeOf<QueryInput>();
      expectTypeOf((await anyTable.query(anyQuery)).records).toEqualTypeOf<RecordOf[]>();
      await anyTable.apply(updateOf(meta, await anyTable.read(recordId), "title", "b"));

      const other = (await tasks.apply({ type: "createRecord", values: {} })).result.recordId;
      const deletion = deleteOf([await tasks.read(recordId), await tasks.read(other)]);
      expectTypeOf(deletion).toEqualTypeOf<
        RecordBatchInput<Fields, readonly [DeleteRecordInput, ...DeleteRecordInput[]]>
      >();
      expectTypeOf((await tasks.apply(deletion)).result).toEqualTypeOf<
        [DeleteRecordResult, ...DeleteRecordResult[]]
      >();

      compileOnly(() => {
        // @ts-expect-error a plain number is not a Revision
        queryOf(meta, state, 1);
        // @ts-expect-error a grid state has pagination
        queryOf(meta, { sorting: [], columnFilters: [] }, current);
        // @ts-expect-error a sort is { id, desc }
        queryOf(meta, { ...state, sorting: [{ field: "title" }] }, current);
        // @ts-expect-error the Revision comes from schema()
        queryOf(meta, state, revision);
        // @ts-expect-error a Record has an id and a Version
        updateOf(meta, { title: "a" }, "title", "a");
        // @ts-expect-error a deletion has a Record
        deleteOf([]);
        // @ts-expect-error a Record has an id and a Version from the engine
        deleteOf([{ id: 1, version: 1 }]);
        // @ts-expect-error grid options come from a Query result
        gridOptionsOf({ records: [] });
        // @ts-expect-error columns need row sorting for their sortFn
        columnsOf(tableFeatures({ columnFilteringFeature }), meta);
        // @ts-expect-error columns need column filtering for their filterFn
        columnsOf(tableFeatures({ rowSortingFeature }), meta);
        const other = tableFeatures({ columnFilteringFeature, rowSortingFeature });
        // @ts-expect-error columns are typed for the features they were built for
        constructTable({ features: other, columns, data: options.data });
      });
      expectTypeOf<Parameters<typeof queryOf>[2]>().toEqualTypeOf<Revision>();
    });
  });
});
