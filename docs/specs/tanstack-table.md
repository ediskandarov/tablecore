# Guarantee 14: TanStack Table adapter

Status: needs-triage

Decisions from the grilling of the TanStack Table integration, kept here until this Guarantee is specified. It builds on Guarantee 13 ([Queries](queries.md)).

## Decisions

- **Package**: `@tablecore/tanstack-table`, depending on `@tablecore/schema`, with `@tanstack/table-core` v8 as a peer dependency. It does not depend on the engine or on React; a Host application takes the React bindings from `@tanstack/react-table`.
- **Bridge, not UI**: the adapter turns TanStack Table state into Queries and Operations. Transport stays with the Host application (ADR 0008), which passes `fetchPage(query) → Promise<Page>` and `apply(op) → Promise<Result>`.
- **Server-side modes**: manual filtering, sorting and pagination; `rowCount` comes from the Query result.
- **Columns**: `columnsFrom(schema)` builds a `ColumnDef` per Field, with `id` the Name, `header` the Label, and the Field type and its filter operators in `meta`. The Host application renders cells.
- **Filters**: the adapter maps `columnFilters` and TanStack's built-in filter functions to Query conditions, for example `inNumberRange` to `gte` and `lte`.
- **Editing**: a cell edit becomes `updateRecord` with `expectedVersion`; a Conflict refetches the page.
- **Proof**: tested apart from the engine, TanStack state in, Query out.

## Out of scope

- `globalFilter`, until search across all Fields exists.
- Turso Cloud as a transport.
