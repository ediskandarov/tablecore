# Guarantee 13: Queries

Status: needs-triage

Decisions from the grilling of the TanStack Table integration, kept here until this Guarantee is specified. It follows Guarantee 12, the engine on Turso ([ADR 0014](../adr/0014-engine-runs-on-turso.md)), so every call is asynchronous.

## Decisions

- **Operation**: `table.query(q)` reads Records of one Table. It changes nothing and leaves no Journal entry.
- **Shape**: a Zod schema in `@tablecore/schema`, `{ filter, sort, page, expectedRevision? }`, naming Fields by Name. The result is `{ records, rowCount, revision }`. An `expectedRevision` that is not the current Revision is a Conflict; an unknown or deleted Field Name is a `ZodError`.
- **Page**: `{ index, size }`, required, size 1–500, offset-based. `records` and `rowCount` come from one snapshot; pages read one after another may see different data.
- **Filter**: conditions joined by AND only, several allowed on one Field.

  | Field type                       | Operators                      |
  | -------------------------------- | ------------------------------ |
  | text, url, email                 | `eq`, `contains`, `isEmpty`    |
  | number                           | `eq`, `lt`, `lte`, `gt`, `gte` |
  | date, `created_at`, `updated_at` | `eq`, `before`, `after`        |
  | checkbox                         | `eq`                           |
  | link                             | `includes`, `isEmpty`          |
  | `id`                             | `in`                           |

  `contains` matches an exact substring, case included (`instr`). `isEmpty` matches no Value, or an empty list for a Link.

- **Sort**: a list of `{ field, desc }`. Text, url and email sort by code point (`BINARY`); other types by their natural order; Links are not sortable. A missing Value sorts last in both directions, and `id` is always the final key, so the order is total.
- **Records**: every Field of the Table is returned. A Link Value is its `RecordId[]`; a Host application reads labels of linked Records with a second Query filtered by `id in`.
- **Speed**: no indexes; a Query scans the Table. The Guarantee is about results, not speed.
- **Proof**: a property test compares `query` with an in-memory model written apart from SQL.

## Out of scope

- Case- and diacritic-insensitive text order and `contains`: a later Guarantee with a key the engine computes when writing.
- Search across all Fields, and a full-text index for it.
- Indexes, whose results must equal a scan.
- A primary Field per Table that gives a Record its label.
- Choosing which Fields a Query returns.
- Cursor pagination.
