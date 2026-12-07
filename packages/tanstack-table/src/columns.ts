import type {
  FieldShapes,
  Operator,
  QueryResult,
  RecordOf,
  TableMetadata,
} from "@tablecore/schema";
import type { ColumnDef, FilterFn, Row, RowData } from "@tanstack/table-core";

import {
  type ColumnType,
  compareValues,
  gridColumnsOf,
  holds,
  operatorsOf,
  resolverOf,
} from "./rules.ts";

declare module "@tanstack/table-core" {
  // oxlint-disable-next-line typescript/no-unused-vars -- an augmentation repeats the type parameters
  interface ColumnMeta<TData extends RowData, TValue> {
    readonly fieldType?: ColumnType;
    readonly operators?: readonly Operator[];
  }
}

const valueOf = (record: Readonly<Record<string, unknown>>, name: string) =>
  record[name] ?? undefined;

const filterFnOf = <T extends RowData>(type: ColumnType): FilterFn<T> => {
  const resolve = resolverOf(type);
  const filterFn: FilterFn<T> = (row, columnId, conditions: ReturnType<typeof resolve>) =>
    conditions.every((condition) => holds(condition, row.getValue(columnId)));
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

const isDescending = <T extends RowData>(row: Row<T>, columnId: string) =>
  row
    .getAllCells()
    .find(({ column }) => column.id === columnId)
    ?.column.getIsSorted() === "desc";

const sortingFn = <T extends RowData>(rowA: Row<T>, rowB: Row<T>, columnId: string) => {
  const a = rowA.getValue(columnId);
  const b = rowB.getValue(columnId);
  if (a !== undefined && b !== undefined) return compareValues(a, b);
  if (a === b) return 0;
  const last = a === undefined ? 1 : -1;
  return isDescending(rowA, columnId) ? -last : last;
};

export const columnsOf = <F extends FieldShapes = FieldShapes>(
  table: TableMetadata,
): ColumnDef<RecordOf<F>>[] =>
  gridColumnsOf(table).map(({ id, type }) => ({
    id,
    header: table.fields.find(({ name }) => name === id)?.label ?? id,
    accessorFn: (record: RecordOf<F>) => valueOf(record, id),
    meta: { fieldType: type, operators: operatorsOf(type) },
    enableSorting: type !== "link",
    sortUndefined: false,
    sortingFn,
    filterFn: filterFnOf(type),
  }));

export const gridOptionsOf = <F extends FieldShapes = FieldShapes>(
  table: TableMetadata,
  { records, rowCount }: QueryResult<F>,
) => ({
  columns: columnsOf<F>(table),
  data: records,
  rowCount,
  getRowId: (record: RecordOf<F>) => String(record.id),
  manualFiltering: true as const,
  manualSorting: true as const,
  manualPagination: true as const,
});
