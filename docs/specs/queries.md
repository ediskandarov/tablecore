# Guarantee 13: Queries

Status: ready-for-agent

## Problem Statement

A Host application that shows a Table as a grid needs more than `read` of one Record by id. It needs the Records that match what the End user typed into the column filters, in the order they clicked, one page at a time, together with how many Records match in total. Today the engine offers no such read, so every host would load every Record, filter and sort it in memory, and do it differently from the next host. And a host that filters by a Field just renamed or deleted by someone else would silently get a wrong answer instead of being told its schema is stale.

## Solution

> A Query returns exactly the Records of one Table that match all its conditions, in its sort order with `id` as the last key and missing Values last, cut to the requested page, together with the number of matching Records and the current Revision; it changes nothing.

`table.query(q)` is a new read on a Table, next to `read`. A Query names Fields by Name, as the grid shows them, and is a Zod schema shared by client and engine, so a Host application checks a Query before sending it. The engine scans the Table: this Guarantee is about results, not speed.

## User Stories

1. As an End user, I want to see the Records of a Table one page at a time, so that a large Table opens quickly.
2. As an End user, I want to see how many Records match, so that I know how many pages there are.
3. As an End user, I want to filter a column, so that I see only the Records I care about.
4. As an End user, I want to filter several columns at once, so that every filter narrows the result.
5. As an End user, I want to put two conditions on one column, such as a number between two bounds, so that I can express a range.
6. As an End user, I want to find text Values that contain what I typed, so that I need not type the whole Value.
7. As an End user, I want to find Records whose Field has no Value, so that I can fill in what is missing.
8. As an End user, I want to filter numbers by equal, less and greater, so that I can find amounts in a range.
9. As an End user, I want to filter dates by on, before and after, so that I can find what falls in a period.
10. As an End user, I want to filter by when a Record was created or last changed, so that I can find new or stale Records.
11. As an End user, I want to filter a checkbox by checked or unchecked, so that I can split done from open.
12. As an End user, I want to find Records that link to a given Record, so that I see everything related to it.
13. As an End user, I want to find Records with no Links in a Field, so that I can connect them.
14. As an End user, I want to sort by any column but a Link, ascending or descending, so that I see Records in the order I need.
15. As an End user, I want to sort by several columns, so that ties in the first are ordered by the next.
16. As an End user, I want Records with no Value to come last whichever direction I sort, so that empty cells never push real data off the first page.
17. As an End user, I want the same Query to give the same order every time, so that a Record never appears on two pages or on none while nothing changes.
18. As an End user, I want to sort by when Records were created or changed, so that I see the newest first.
19. As a Host application developer, I want to call `table.query(q)` with filters, sort and a page, so that one call answers a grid.
20. As a Host application developer, I want Fields named by Name in a Query, so that a grid column maps to a Query without a lookup.
21. As a Host application developer, I want to filter and sort by `id`, `created_at` and `updated_at`, so that engine Columns work like Fields.
22. As a Host application developer, I want to fetch the Records with given ids in one Query, so that I can show the labels of linked Records.
23. As a Host application developer, I want every Record in the result shaped exactly like `read`, so that one renderer serves both.
24. As a Host application developer, I want the page size limited to 500, so that a single Query never loads a whole large Table.
25. As a Host application developer, I want a page beyond the last to return no Records with the right count, so that paging past the end is not an error.
26. As a Host application developer, I want the Records and the count to come from one state of the Document, so that the count never disagrees with the page.
27. As a Host application developer, I want the current Revision in every result, so that I notice when my schema is stale.
28. As a Host application developer, I want to state the Revision my Query was built for and have it refused with a `ConflictError` if the schema changed, so that a renamed Field never answers for another.
29. As a Host application developer, I want an unknown or deleted Field Name rejected with a `ZodError` at its path, so that I can show which part of the Query is wrong.
30. As a Host application developer, I want an operator that does not fit the Field type, or a Value of the wrong type, rejected with a `ZodError`, so that a Query never silently means something else.
31. As a Host application developer, I want sorting by a Link rejected, so that I am not given an order nobody defined.
32. As a Host application developer, I want a Query schema built from the Fields, the same one the engine uses, so that I check a Query in the browser before sending it.
33. As a Host application developer, I want the compiler to accept only the Table's Field Names, the operators of each Field type and Values of the right type, so that a typo fails at build time.
34. As a Host application developer, I want the result typed like `read`, so that my grid code knows each column's Value type.
35. As a Host application developer, I want a Query to wait for writes I called before it, so that I see what I just wrote.
36. As a Host application developer, I want a Query to leave no Journal entry and keep the Revision, so that reading never disturbs undo or other clients.
37. As an engine maintainer, I want a property test that compares every Query with a model built from `read`, so that SQL and the documented meaning cannot drift apart.
38. As an engine maintainer, I want Queries in the model-based test, so that results stay right after renames, deletes, undo and prune.
39. As an engine maintainer, I want every Query to run on Turso with standard SQL only, so that it holds wherever the engine runs (ADR 0014).

## Implementation Decisions

### Operation

- `Table.query(query)` returns a `Promise` of `{ records, rowCount, revision }`. It runs in the Document's queue like every other call (Guarantee 12) and reads one state of the Document: `records` and `rowCount` come from one transaction.
- A Query writes nothing: no Journal entry, no change of Revision, Version or Timestamp, and the next `seq` is unchanged.
- An unknown Table rejects with `UnknownIdError`, as `read` does.

### Query shape

A Zod schema in `@tablecore/schema`, built from a Table's Fields by `querySchemaOf(fields)`, as `recordSchemaOf` builds the Record schema. The engine validates every Query against the current Metadata with the same function; the Host application may build it from `schema()`.

Type shape, trimmed to the decisions:

```ts
Query<F> = {
  filter?: Condition<F>[]                      // default []; all conditions must hold (AND)
  sort?: { field: SortableName<F>; desc?: boolean }[]   // default []; no field twice
  page: { index: number; size: number }        // index ≥ 0, size 1–500
  expectedRevision?: Revision
}
Condition<F> = { field: Name; op: Operator; value?: … }  // op and value fixed by the Field type
QueryResult<F> = { records: RecordOf<F>[]; rowCount: number; revision: Revision }
```

- A Query names Fields by Name; the engine Columns `id`, `created_at` and `updated_at` are named the same way.
- A Name that is not a live Field of the Table, an operator the Field type lacks, a Value of the wrong type, a Link in `sort`, a Field sorted twice, or a page out of range is a `ZodError` whose path points into the Query, such as `["filter", 2, "op"]`.
- An `expectedRevision` other than the current Revision is a `ConflictError` with reason `revision`, as for `apply`.

### Filter

| Field type                 | Operators                      | Value                                       |
| -------------------------- | ------------------------------ | ------------------------------------------- |
| text, url, email           | `eq`, `contains`, `isEmpty`    | a string; `contains` takes a non-empty one  |
| number                     | `eq`, `lt`, `lte`, `gt`, `gte` | a finite number                             |
| date                       | `eq`, `before`, `after`        | a calendar date, as written to a date Field |
| `created_at`, `updated_at` | `eq`, `before`, `after`        | a `Timestamp`                               |
| checkbox                   | `eq`                           | a boolean                                   |
| link                       | `includes`, `isEmpty`          | a `RecordId` for `includes`                 |
| `id`                       | `in`                           | up to 500 `RecordId`s                       |

- Conditions are joined by AND; one Field may have several.
- `eq` compares exactly, case included. `contains` matches an exact substring, case included. Folding case and diacritics is a later Guarantee (ADR 0014).
- `isEmpty` matches a Record with no Value in that Field, or with no Links in a Link Field. `isEmpty` takes no Value.
- A Record with no Value never matches a comparison: `eq`, `lt`, `before`, `contains` and the others.
- `before` and `after` are strict. Dates and Timestamps compare as their ISO strings, which is their order in time.
- `includes` matches a Record whose Link Value contains that `RecordId`, whether or not it is still a live Record.
- `in` with an empty list matches nothing.

### Sort

- The sort keys come first, in order; `id` ascending is always the last key, so the order is total.
- Text, url and email sort by code point (`BINARY`); numbers by value; dates and Timestamps by time; a checkbox puts unchecked before checked.
- A Record with no Value in a sort Field comes after every Record with a Value, ascending or descending.
- `id` may be a sort key itself; then it is not repeated.

### Page and result

- `page.index` counts from 0; the result holds the Records from `index × size`, at most `size` of them. A page past the last returns no Records.
- `rowCount` is the number of Records matching the filter, regardless of the page.
- Each Record is what `read` returns for it: `id`, `version`, `created_at`, `updated_at`, and every live Field, a Link as its ordered `RecordId[]`.
- No Field selection: every live Field is returned.

### SQL

- Every statement is built with the `sql` tag; Names are quoted, Values bound (Guarantee 7).
- Only SQL that Turso supports (ADR 0014): `instr` for `contains`, `json_each` for `in`, `EXISTS` on the Link's link table for `includes` and `isEmpty`, ordering with `IS NULL` before each key for missing-last, `LIMIT` and `OFFSET`, and `count(*)` with the same filter.
- No index is created; a Query scans the Table.

### Interface

- `operations.md` gains `Table.query`, the Query schema, `querySchemaOf` and a row for Guarantee 13 under **Implemented by**.
- `GLOSSARY.md` already defines **Query**.

## Testing Decisions

- Test through the public interface ([Operations](operations.md)): `table.query`, `apply`, `read`, `schema()`, `checkInvariants()`. A good test asserts what a Host application observes and never the SQL a Query runs.
- **Query equals model**: a property test builds a Table with Fields of every Field type and a Link (to its own Table and to another), writes arbitrary Records through `apply`, and runs arbitrary Queries. The expected result comes from reading every Record with `read` and applying the documented filter, sort and page in plain TypeScript. `records` and `rowCount` must be equal. The model never sees SQL. Prior art: `model.test.ts`, `agreement.test.ts`.
- **Model-based test**: the `fc.commands` model gains a Query command, so Queries are checked after renames, deleted Fields and Tables, undo and prune, with their run counts.
- **Rejections**: every rule of the Query shape has a case rejected with a `ZodError` at its path, or a `ConflictError` for a stale Revision, and the Document is unchanged.
- **Read only**: after any Query, `schema().revision`, the Journal, the next `seq` and every Record are what they were.
- **Schema agreement**: `querySchemaOf` built from `schema()` accepts and rejects the same Queries as the engine.
- **Order is total**: equal sort Values are ordered by `id`, so the pages of one Query, read one after another on an unchanged Document, hold every matching Record exactly once.
- **Types**: `types.test.ts` proves that Field Names come from the Table, that operators and Values follow the Field type, that a Link cannot be a sort key, and that `records` have the type of `read`, with `@ts-expect-error` for each rejected form.
- The whole suite runs on Turso (Guarantee 12).

## Out of Scope

- Case- and diacritic-insensitive text order and `contains`: a later Guarantee, with a key the engine computes when writing (ADR 0014).
- Search across all Fields and a full-text index.
- Indexes; a later Guarantee must prove that results equal a scan.
- A primary Field that gives a Record its label.
- Choosing which Fields a Query returns.
- OR, NOT and nested conditions.
- Cursor pagination and consistency across pages while the Document changes.
- Sorting by a Link.
- The TanStack Table adapter: Guarantee 14 ([tanstack-table](tanstack-table.md)).

## Further Notes

- This Guarantee builds on Guarantee 12: the engine is asynchronous and runs on Turso. Its implementation starts from the branch where Guarantee 12 is merged.
- The decisions come from the grilling of the TanStack Table integration; the adapter that maps TanStack Table state onto Queries is specified apart.
