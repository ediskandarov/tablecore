# Guarantee 14: TanStack Table adapter

Status: ready-for-agent

## Problem Statement

A Host application developer who builds a grid for a Table reaches for TanStack Table, the common headless grid for React, Vue, Solid and plain TypeScript. To drive it from tablecore today they must write their own glue: turn each Field into a column, turn the grid's sorting, column filters and page into a Query, map the result back to rows, and turn a cell edit into an `updateRecord` with the right Version. Each host writes this glue differently and gets the edges wrong. TanStack's own filter and sort functions also disagree with the engine: `includesString` ignores case while `contains` does not, `inNumberRange` lets a missing Value through because `null >= 0` is true in JavaScript, and its default text sort is not code point order. So the same grid shows different rows depending on whether it filters on the server or in the browser.

## Solution

> A grid driven by the adapter shows exactly the Records, in the same order and with the same count, that TanStack Table itself shows when it filters, sorts and pages all Records of the Table in the browser with the columns the adapter gives.

`@tablecore/tanstack-table` is a small package of pure functions between TanStack Table and tablecore. It builds columns from a Table's Metadata, turns TanStack Table state into a Query, turns a Query result into grid options, and turns a cell edit into an Operation. Its columns carry filter and sort functions that follow the engine's rules, so the browser and the engine agree. Transport, loading state and UI stay with the Host application (ADR 0008).

## User Stories

1. As a Host application developer, I want columns built from a Table's Metadata, so that the grid follows the schema without hand-written columns.
2. As a Host application developer, I want each column's id to be the Field's Name and its header the Field's Label, so that state and display line up with tablecore.
3. As a Host application developer, I want each column to carry its Field type and filter operators, so that I can render the right cell and filter control.
4. As a Host application developer, I want columns for `id`, `created_at` and `updated_at`, so that End users can sort and filter by them, and I hide them with column visibility when not wanted.
5. As a Host application developer, I want a Link column to be unsortable, so that the grid never offers an order the engine refuses.
6. As a Host application developer, I want one call that turns TanStack Table's `sorting`, `columnFilters` and `pagination` into a Query, so that server-side mode needs no glue.
7. As a Host application developer, I want the Query to state the Revision my columns were built from, so that a schema changed by someone else is refused instead of misread.
8. As a Host application developer, I want an invalid grid state rejected with a `ZodError` whose path points into the TanStack state, so that I can show which column filter is wrong.
9. As a Host application developer, I want one call that turns a Query result into grid options with manual filtering, sorting and pagination, so that I pass them straight to TanStack Table.
10. As a Host application developer, I want each row's id to be the Record's id, so that selection and re-renders follow Records, not positions.
11. As a Host application developer, I want `rowCount` from the Query result, so that TanStack Table computes the page count.
12. As an End user, I want a text filter to find Values containing what I typed, case included, as the engine does.
13. As a Host application developer, I want to set a text column filter to a plain string, so that a standard text input works unchanged.
14. As an End user, I want a number filter with a lower and an upper bound, either optional, so that I can find amounts in a range.
15. As a Host application developer, I want to set a number column filter to `[min, max]`, so that the usual range control works unchanged.
16. As an End user, I want a checkbox filter for checked or unchecked.
17. As a Host application developer, I want to set a checkbox column filter to a boolean.
18. As a Host application developer, I want to set any column filter to a list of engine conditions, so that dates, Timestamps, Links, `id` and `isEmpty` are reachable.
19. As a Host application developer, I want an empty filter value, such as an empty string or `[undefined, undefined]`, to mean no filter, so that clearing an input clears the filter.
20. As an End user, I want sorting by several columns in the order I chose them, with `id` breaking ties.
21. As an End user, I want Records with no Value to come last in either sort direction, in the browser as on the server.
22. As a Host application developer, I want columns whose filter and sort functions follow the engine's rules, so that switching a small Table to browser-side mode shows the same rows.
23. As a Host application developer, I want a page size above 500 rejected, so that a grid never asks for more than a Query returns.
24. As a Host application developer, I want one call that turns a cell edit into an `updateRecord` with the Record's Version as `expectedVersion`, so that a concurrent edit is refused instead of overwritten.
25. As a Host application developer, I want an edit of `id`, `created_at` or `updated_at`, or a Value of the wrong type, rejected before sending, so that I can show the error at once.
26. As a Host application developer, I want the adapter not to depend on the engine, so that it runs in the browser.
27. As a Host application developer, I want the adapter not to depend on React or any framework, so that I use TanStack's binding for mine.
28. As a Host application developer, I want everything typed from the Table's Fields where the compiler knows them, so that rows are `RecordOf<F>`.
29. As an engine maintainer, I want a test that compares the server path with TanStack Table's own browser-side row models over arbitrary grid states, so that the adapter and the engine never drift apart.

## Implementation Decisions

### Package

- A new package `@tablecore/tanstack-table` in the workspace. It depends on `@tablecore/schema` and `zod`. `@tanstack/table-core` v8 is a peer dependency. `@tablecore/engine` is only a development dependency, for tests. No framework is a dependency.
- `CLAUDE.md` lists the new package under Repository.
- The package is pure functions with no I/O and no state. The Host application loads pages and sends Operations itself; this replaces the `fetchPage` and `apply` parameters of the earlier draft, because loading state belongs to the framework (React Query, SWR or the host's own hooks).

### Interface

Type shape, trimmed to the decisions:

```ts
columnsOf<F>(table: TableMetadata): ColumnDef<RecordOf<F>>[]
queryOf<F>(table: TableMetadata, state: GridState, revision: Revision): QueryInput<F>
gridOptionsOf<F>(table: TableMetadata, result: QueryResult<F>): {
  columns; data; rowCount; getRowId; manualFiltering: true; manualSorting: true; manualPagination: true
}
updateOf<F>(table: TableMetadata, record: RecordOf<F>, columnId: string, value: unknown): UpdateRecordInput<F>

GridState = Pick<TableState, "sorting" | "columnFilters" | "pagination">
```

`TableMetadata` is a Table from `schema()`, and `revision` is the Revision `schema()` returned with it.

### Columns

- One column per live Field, in Metadata order, then `id`, `created_at` and `updated_at`. `version` gets no column.
- A column's `id` is the Name, its `header` the Label (the engine Column's own name for the three engine columns), and its `meta` holds the Field type and the filter operators from `@tablecore/schema`. For the three engine columns the Field type is the column's own name.
- The accessor returns the Record's Value, with a missing Value as `undefined`; a Link returns its `RecordId[]`.
- A Link column has `enableSorting: false`.
- Every column's `sortingFn` puts a missing Value last in both directions itself. `sortUndefined: "last"` is not used: in TanStack Table 8.21 it ends the comparison when both Values are missing, so the next sort key is never consulted.
- TanStack Table breaks the remaining ties by input order, so in browser-side mode the Host application passes Records in `id` order, as a Query returns them.
- Every column has its own `sortingFn` and `filterFn` that follow the engine's rules (Guarantee 13): text, url and email by code point; numbers by value; dates and Timestamps as their ISO strings; unchecked before checked; filter conditions as in Guarantee 13, including that a missing Value never matches a comparison.

### Grid state to Query

- `sorting` becomes `sort` in the same order, `{ id, desc }` to `{ field, desc }`.
- `pagination` `{ pageIndex, pageSize }` becomes `page` `{ index, size }`.
- Each column filter becomes conditions on its column, and all of them are joined by AND:

  | Column           | Filter value       | Conditions                                          |
  | ---------------- | ------------------ | --------------------------------------------------- |
  | text, url, email | a string           | `contains`; `""` gives none                         |
  | number           | `[min, max]`       | `gte` min, `lte` max; an `undefined` end gives none |
  | checkbox         | a boolean          | `eq`                                                |
  | any              | `{ op, value? }[]` | those conditions, as the engine takes them          |

- `revision` becomes `expectedRevision`.
- The Query is checked with `querySchemaOf`. A wrong value, an unknown column id, a Link in `sorting` a page size above 500, or a column filtered twice throws a `ZodError` whose path points into the grid state, such as `["columnFilters", 1, "value"]` or `["sorting", 0, "id"]`. TanStack Table keeps one filter per column, so a second filter on one column would mean something else in the browser.
- A column's `filterFn` reads the same filter values the same way, so browser and server take one filter value to mean one thing.

### Result to grid options

- `data` is the Query's `records`, `rowCount` its `rowCount`, and `getRowId` gives the Record's `id` as a string. Manual filtering, sorting and pagination are on.

### Cell edits

- `updateOf` builds `{ type: "updateRecord", recordId, expectedVersion, values: { [Name]: value } }` from the Record's `id` and `version`.
- The column must be a live Field, not `id`, `created_at` or `updated_at`. The value is checked with the Field's write schema from `@tablecore/schema`; a wrong one throws a `ZodError` at `["values", Name]`.
- The Host application sends it with `table.apply`. A Conflict means the Record changed; the host reloads the page.

## Testing Decisions

- A good test drives the adapter as a Host application does: real `@tanstack/table-core` with the columns and options the adapter returns, and the real engine as the server, called in process. It never asserts how the adapter is built.
- **Browser equals server**: a property test builds a Table with Fields of every Field type and a Link, writes arbitrary Records through the engine, and generates arbitrary grid states: sorting on several columns, column filters in every accepted form including empty ones, and pages including past the last. On one side, TanStack Table gets all Records and its own filtered, sorted and paginated row models, with manual modes off. On the other, `queryOf`, `table.query` and `gridOptionsOf`, with manual modes on. The row ids, their Values and the row count must be equal. Prior art: `queries.test.ts` and its model.
- **Columns**: ids, headers, `meta`, `getCanSort()` false for a Link, the three engine columns.
- **Rejections**: every rule of the grid state mapping throws a `ZodError` at its path.
- **Revision**: a Query from columns built before a schema change is refused by the engine with a `ConflictError`.
- **Edits**: an Operation from `updateOf` applies through `table.apply`; one built from a stale Record is refused with a `ConflictError`; an edit of an engine column or with a wrong Value throws a `ZodError`.
- **Types**: the package's own type test proves that rows are `RecordOf<F>`, that `queryOf` returns a `QueryInput<F>` that `table.query` accepts, and that `updateOf` returns what `table.apply` accepts.
- Every test runs on Turso through the engine (Guarantee 12).

## Out of Scope

- React, Vue, Solid or any other binding, and any UI component: the host takes TanStack's binding.
- Loading pages, caching, retries and transport: the Host application's.
- `globalFilter`, until search across all Fields exists.
- Labels of linked Records: the host reads them with a second Query filtered by `id in` (Guarantee 13).
- Grouping, aggregation, expanding rows and row selection rules.
- Saving column order, sizes or visibility.
- Turso Cloud.

## Further Notes

- The decisions come from the grilling of the TanStack Table integration and the agreement on test seams.
- The browser-equals-server test refuted `sortUndefined: "last"` on TanStack Table 8.21.3; it is what proves the order on any later version.
