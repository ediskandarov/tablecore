import {
  type FieldShapes,
  type QueryInput,
  querySchemaOf,
  type Revision,
  type TableMetadata,
} from "@tablecore/schema";
import type { ColumnFiltersState, PaginationState, SortingState } from "@tanstack/table-core";
import { z } from "zod";

import { filterValueOf, gridColumnsOf, nonEmpty, onlyOnce, type Part, pathOf } from "./rules.ts";

export type GridState = {
  sorting: SortingState;
  columnFilters: ColumnFiltersState;
  pagination: PaginationState;
};

const gridStateSchemaOf = (table: TableMetadata) =>
  z.object({
    sorting: z.array(z.strictObject({ id: z.string(), desc: z.boolean() })),
    columnFilters: z
      .array(
        z.discriminatedUnion(
          "id",
          nonEmpty(
            gridColumnsOf(table).map(({ id, type }) =>
              z.strictObject({ id: z.literal(id), value: filterValueOf(type) }),
            ),
          ),
        ),
      )
      .superRefine(onlyOnce("A grid filters each column once")),
    pagination: z.strictObject({ pageIndex: z.unknown(), pageSize: z.unknown() }),
  });

type Origin = { filter: number; part: Part };

const renamed: Readonly<Record<string, string>> = {
  sort: "sorting",
  field: "id",
  page: "pagination",
  index: "pageIndex",
  size: "pageSize",
  expectedRevision: "revision",
};

const gridPathOf = (path: readonly PropertyKey[], origins: readonly Origin[]) => {
  const [head, index, ...rest] = path;
  const origin = typeof index === "number" ? origins[index] : undefined;
  if (head === "filter" && origin !== undefined) {
    return ["columnFilters", origin.filter, "value", ...pathOf(origin.part, rest)];
  }
  return path.map((key) => (typeof key === "string" ? (renamed[key] ?? key) : key));
};

export const queryOf = <F extends FieldShapes = FieldShapes>(
  table: TableMetadata,
  state: GridState,
  revision: Revision,
): QueryInput<F> => {
  const { sorting, columnFilters, pagination } = gridStateSchemaOf(table).parse(state);
  const origins = columnFilters.flatMap(({ value }, filter) =>
    value.map((part) => ({ filter, part })),
  );
  const query = {
    filter: columnFilters.flatMap(({ id, value }) =>
      value.map(({ condition }) => ({ field: id, ...condition })),
    ),
    sort: sorting.map(({ id, desc }) => ({ field: id, desc })),
    page: { index: pagination.pageIndex, size: pagination.pageSize },
    expectedRevision: revision,
  };
  const parsed = querySchemaOf(table.fields).safeParse(query);
  if (!parsed.success) {
    throw new z.ZodError(
      parsed.error.issues.map((issue) => ({ ...issue, path: gridPathOf(issue.path, origins) })),
    );
  }
  return parsed.data as QueryInput<F>;
};
