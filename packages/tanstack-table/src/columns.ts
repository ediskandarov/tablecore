import type {
  FieldShapes,
  Operator,
  QueryResult,
  RecordOf,
  TableMetadata,
} from "@tablecore/schema";
import type {
  CellData,
  ColumnDef,
  FilterFn,
  RowData,
  SortFn,
  StockFeatures,
  TableFeatures,
} from "@tanstack/table-core";

import {
  type ColumnType,
  compareValues,
  gridColumnsOf,
  holds,
  operatorsOf,
  resolverOf,
} from "./rules.ts";

declare module "@tanstack/table-core" {
  /* oxlint-disable typescript/no-unused-vars -- an augmentation repeats the type parameters */
  interface ColumnMeta<
    in out TFeatures extends TableFeatures,
    in out TData extends RowData,
    TValue extends CellData = CellData,
  > {
    readonly fieldType?: ColumnType;
    readonly operators?: readonly Operator[];
  }
  /* oxlint-enable typescript/no-unused-vars */
}

export type GridFeatures = TableFeatures &
  Pick<StockFeatures, "columnFilteringFeature" | "rowSortingFeature">;

const valueOf = (record: Readonly<Record<string, unknown>>, name: string) =>
  record[name] ?? undefined;

const filterFnOf = <TData extends RowData>(type: ColumnType): FilterFn<GridFeatures, TData> => {
  const resolve = resolverOf(type);
  const filterFn: FilterFn<GridFeatures, TData> = (
    row,
    columnId,
    conditions: ReturnType<typeof resolve>,
  ) => conditions.every((condition) => holds(condition, row.getValue(columnId)));
  filterFn.resolveFilterValue = resolve;
  filterFn.autoRemove = (value) => {
    try {
      return resolve(value).length === 0;
    } catch {
      return false;
    }
  };
  return filterFn;
};

const sortFnOf =
  <TData extends RowData>(): SortFn<GridFeatures, TData> =>
  (rowA, rowB, columnId) =>
    compareValues(rowA.getValue(columnId), rowB.getValue(columnId));

export const columnsOf = <TFeatures extends GridFeatures, F extends FieldShapes = FieldShapes>(
  _features: TFeatures,
  table: TableMetadata,
): ColumnDef<TFeatures, RecordOf<F>>[] =>
  gridColumnsOf(table).map(({ id, type }): ColumnDef<GridFeatures, RecordOf<F>> => ({
    id,
    header: table.fields.find(({ name }) => name === id)?.label ?? id,
    accessorFn: (record: RecordOf<F>) => valueOf(record, id),
    meta: { fieldType: type, operators: operatorsOf(type) },
    enableSorting: type !== "link",
    sortUndefined: "last",
    sortFn: sortFnOf<RecordOf<F>>(),
    filterFn: filterFnOf<RecordOf<F>>(type),
  })) as ColumnDef<TFeatures, RecordOf<F>>[];

export const gridOptionsOf = <F extends FieldShapes = FieldShapes>({
  records,
  rowCount,
}: QueryResult<F>) => ({
  data: records,
  rowCount,
  getRowId: (record: RecordOf<F>) => String(record.id),
  manualFiltering: true as const,
  manualSorting: true as const,
  manualPagination: true as const,
});
