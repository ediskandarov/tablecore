# TanStack Table v9

Status: ready-for-agent
Part of: [Guarantee 14: TanStack Table adapter](../tanstack-table.md)

## What to build

Move `@tablecore/tanstack-table` from TanStack Table 8.21 to v9, as the spec's Package, Interface, Columns and Result sections now describe it. `columnsOf` takes the Host application's features and types the columns for them; `gridOptionsOf` takes only the Query result and holds no columns; `GridState` names its three slices directly; columns use `sortFn` with `sortUndefined: "last"` instead of finding the sort direction themselves. `queryOf` and `updateOf` keep their behaviour. Release all three packages as 0.2.0.

## Blocked by

None.

## Acceptance criteria

- [x] `@tanstack/table-core` is a peer dependency `^9` and a development dependency pinned at 9.3.1; nothing of v8 remains.
- [x] `columnsOf(features, table)` returns columns typed for the host's features; features without `columnFilteringFeature` or `rowSortingFeature` are a compile error, proved with `@ts-expect-error`.
- [x] Columns carry `sortFn`, `sortUndefined: "last"` and their own `filterFn`; no column looks up its sort direction.
- [x] `ColumnMeta` is augmented with the v9 type parameters, and `meta.fieldType` and `meta.operators` are typed for the host.
- [x] `gridOptionsOf(result)` returns `data`, `rowCount`, `getRowId` and the three manual modes, and no columns.
- [x] `GridState` is `{ sorting: SortingState; columnFilters: ColumnFiltersState; pagination: PaginationState }`.
- [x] Tests build their tables with `constructTable` and the host's features, and the browser-equals-server property passes on 9.3.1.
- [x] An example sorts by several keys whose first has missing Values, ascending and descending, and the browser and the server agree.
- [x] An empty filter value still removes the filter in v9, where only `autoRemove` decides.
- [x] If an `as` is needed on the result of `columnsOf`, there is exactly one, and `CLAUDE.md` names the exception; `CLAUDE.md` says TanStack Table v9.
- [x] Every package is at version 0.2.0 and `bun.lock` matches.
- [x] `bun run verify` and `bun run test:deep` pass.
