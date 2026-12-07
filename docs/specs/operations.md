# Operations: the public interface

Status: ready-for-agent

This is the contract every guarantee builds on. Implement only the parts the current guarantee lists under **Implemented by**.

## Problem Statement

A Host application needs one stable way to create and change Tables and Fields, write Records, read them back, and know when the schema it holds is stale. Names must stay readable in the SQLite file, every change must be reversible until the Journal is pruned, and a client working from an old schema must not write into the wrong Field.

## Solution

Two kinds of Operation, both plain data validated by Zod: schema Operations through `doc.apply`, Record Operations through `doc.table(tableId).apply`. Every Operation is appended to one Journal with its inverse. The schema has a Revision; any `apply` can require it with `expectedRevision`.

## User Stories

1. As a Host application developer, I want to create a Table with its Fields in one Operation, so that a Table never exists half-built.
2. As a Host application developer, I want to give every Table and Field a Name and a Label, so that the SQLite file is readable and End users see their own wording.
3. As a Host application developer, I want an invalid Name rejected rather than repaired, so that the Name I sent is the Name that exists.
4. As a Host application developer, I want to rename a Table or Field by its id, so that references survive the rename.
5. As a Host application developer, I want a deleted Table or Field to free its Name at once, so that End users can reuse it.
6. As a Host application developer, I want Operations to be data validated by a Zod schema, so that the client can check them before sending.
7. As a Host application developer, I want to read the current schema with its Revision, so that I can build forms and Zod schemas for it.
8. As a Host application developer, I want a write made against a stale schema rejected, so that a renamed Field never receives a Value meant for another.
9. As a Host application developer, I want Record writes by other clients to leave the Revision alone, so that they do not reject my writes.
10. As a Host application developer, I want to read a Record as an object keyed by Field Names, validated by the Record's Zod schema.
11. As a Host application developer, I want to update only some Fields of a Record, so that the others stay untouched.
12. As an End user, I want to undo my changes to Records and to the schema, so that a mistake is not final.
13. As a Host application operator, I want to prune the Journal, so that it does not grow forever and deleted data is finally removed.
14. As an engine maintainer, I want one call that reports every broken invariant, so that each guarantee's tests can check it after any sequence of Operations.

## Implementation Decisions

### Names, Labels and ids

- **Name**: `^[a-z][a-z0-9_]*$`, at most 64 characters, never `id`, `version`, `created_at`, `updated_at` or `sqlite_*`, unique among live Tables of a Document or live Fields of a Table. Validated, never derived or repaired (ADR 0009).
- **Label**: required string stored as given; rejected if empty, whitespace-only, longer than 255 characters, or containing control characters or lone surrogates. Not unique.
- `tableId`, `fieldId`, `recordId`: `INTEGER PRIMARY KEY AUTOINCREMENT`, never reused.
- All Columns are nullable; `NULL` means no Value. Field order is the client's concern.

### Interface

Type shape, trimmed to the decisions:

```ts
// @tablecore/schema: every type below is z.input or z.output of these schemas
fieldType: z.ZodEnum<["text", "number", "checkbox", "date", "link", "url", "email"]>  // reads brand date, url, email as CalendarDate, Url, Email
columnFieldType: z.ZodEnum<["text", "number", "checkbox", "date", "url", "email"]>  // Field types stored in a Column
fieldValue: { [T in FieldType]: z.ZodType }   // normalize_T, see Guarantee 1; link: RecordId[] without duplicates
recordValue: { [T in FieldType]: z.ZodType }  // a Value or null in a Record; link: null reads as []
name: z.ZodType<Name>                          // branded
label: z.ZodType<string>
tableId, fieldId, recordId: z.ZodType<TableId | FieldId | RecordId>  // branded; parse a plain number
schemaOperation: z.ZodDiscriminatedUnion       // by "type"
recordOperation: z.ZodDiscriminatedUnion       // by "type"
documentSchema, tableMetadata, fieldMetadata   // what schema() returns; a link Field also has targetTableId
recordSchemaOf(fields): RecordSchema<F>        // the same Record schema on client and engine
querySchemaOf(fields): QuerySchema<F>          // the same Query schema on client and engine
operators, engineOperators                     // the filter operators of each Field type and engine Column, with their Value schemas
pageSizeLimit                                  // 500, the largest page a Query returns
QuerySchema<F>: {                              // strict; a Field or engine Column is named by its Name
  filter?: { field; op; value? }[]             // default []; AND; op and value fixed by the Field type
  sort?: { field; desc?: boolean }[]           // default []; no Link, no field twice; id ascending is the last key
  page: { index: number; size: number }        // index ≥ 0, size 1–500
  expectedRevision?: Revision
}

// @tablecore/engine
openDocument(path: string, options?: { clock?: () => number }): Promise<Document>  // ":memory:" for tests; clock in epoch ms, system clock by default

Document
  apply<F>(op: CreateTableInput<F>, options?: { expectedRevision?: Revision }): Promise<{ seq; revision; result: { tableId: TableId<F>; fieldIds: FieldId[] } }>
  apply(op: { type: "undo"; seq: Seq }): Promise<{ seq; revision; result: {} }>
  table<F>(tableId: TableId<F>): Promise<Table<F>>  // F: the Fields createTable declared, or any Fields for an id from schema()
  schema(): Promise<DocumentSchema & { revision }>
  prune(options: { keepLast: number }): Promise<void>
  checkInvariants(): Promise<Violation[]>      // empty when every invariant holds
  close(): Promise<void>                       // finishes the calls made before it; later calls reject with ClosedError

Table<F>
  apply(op: CreateRecordInput<F> | UpdateRecordInput<F> | DeleteRecordInput, options?: { expectedRevision?: Revision }): Promise<{ seq; result }>
  read(recordId: RecordId): Promise<RecordOf<F>>  // { id: RecordId; version: Version; created_at: Timestamp; updated_at: Timestamp; [name]: Value | null }; a link reads as RecordId[]
  query(query: QueryInput<F>): Promise<{ records: RecordOf<F>[]; rowCount: number; revision: Revision }>  // writes nothing
  recordSchema(): Promise<RecordSchema<F>>     // strict; writes use .omit({ id: true }).partial()
```

Each Operation has its own `apply` overload, so the compiler checks Field Names and Value types against the Table's Fields. The engine still validates every Operation at runtime.

| Operation      | Through                    | Shape                                                                   | `result`              |
| -------------- | -------------------------- | ----------------------------------------------------------------------- | --------------------- |
| `createTable`  | `doc.apply`                | `name`, `label`, `fields: { name, label, fieldType, targetTableId? }[]` | `tableId`, `fieldIds` |
| `renameTable`  | `doc.apply`                | `tableId`, `name?`, `label?`                                            |                       |
| `deleteTable`  | `doc.apply`                | `tableId`                                                               |                       |
| `addField`     | `doc.apply`                | `tableId`, `name`, `label`, `fieldType`, `targetTableId?`               | `fieldId`             |
| `renameField`  | `doc.apply`                | `fieldId`, `name?`, `label?`                                            |                       |
| `deleteField`  | `doc.apply`                | `fieldId`                                                               |                       |
| `createRecord` | `table.apply`              | `values` (missing Fields have no Value)                                 | `recordId`, `version` |
| `updateRecord` | `table.apply`              | `recordId`, `expectedVersion`, `values` (missing Fields unchanged)      | `version`             |
| `deleteRecord` | `table.apply`              | `recordId`, `expectedVersion`                                           |                       |
| `batch`        | `doc.apply`, `table.apply` | `operations`: schema Operations, or Record Operations of that Table     | tuple of results      |
| `undo`         | `doc.apply`                | `seq` of any Journal entry; not inside a batch                          |                       |

- Every call that touches a Document returns a `Promise`, and the calls of one Document run one at a time in the order they were made, reads included. Each `Promise` settles with its own call's result or error; a failed call leaves the queue running.
- An invalid Operation or Value is rejected with a `ZodError` whose path names the offending Field; the Document is unchanged. A stale `expectedRevision`, a stale `expectedVersion`, a delete of a linked Record and a refused undo are rejected with a `ConflictError` carrying its reason (`revision`, `version`, `linked`, `undo`); an unknown id with an `UnknownIdError`; a Name another live Table of the Document, or another live Field of the same Table, holds when the Operation runs with a `NameTakenError` carrying `taken`, a `TakenName` from `@tablecore/schema` with its `kind` (`table`, `field`), its `name` and, for a Field only, its `tableId`, and its `path`, checked after the `ConflictError` of reason `revision`, the `ZodError` and the `UnknownIdError`; a clock reading that is not an integer of epoch milliseconds in years 0001–9999 fails the Operation, batch or undo with a `ClockError` carrying the reading; a call on a closed Document rejects with a `ClosedError`; all five are distinct from validation errors.
- A **Timestamp** is a branded string, ISO 8601 UTC with milliseconds, `YYYY-MM-DDTHH:mm:ss.sssZ`, in years 0001–9999; it sorts as text in time order.
- A **Query** (`table.query`) returns the Records of one Table matching all its conditions, sorted by its keys with missing Values last and `id` ascending as the last key, cut to its page, with the number of matching Records and the current Revision; `records` and `rowCount` come from one transaction, and it writes nothing. An invalid Query is a `ZodError` at its path in the Query, a stale `expectedRevision` a `ConflictError` of reason `revision`, checked first. Operators, Values and order per Field type: [Queries](queries.md).
- Changing a Field's type is not an Operation yet.
- A **Link Field** has `fieldType: "link"` and a `targetTableId`, the id of a live Table, which only a Link Field has and which never changes. `createTable` may hold a Link Field only to a Table that already exists; a Link of a Table to itself is added with `addField`. A missing target is rejected with an `UnknownIdError` at `["targetTableId"]`, or `["fields", i, "targetTableId"]` in `createTable`.
- A **Link Value** is an array of `recordId`s of the target Table, written and read in the same order. `createRecord` writes the list and `updateRecord` replaces it whole. Duplicates are rejected with a `ZodError` at the duplicate; `null` clears the list, and a Link with no Records reads as `[]`. A `recordId` that is not a live Record of the target Table is rejected with an `UnknownIdError` at `["values", <Field Name>, <index>]`. Writing a Link changes the Version of the Record that holds it, and nothing else.
- A Link Field has no Column: its Links live in a link table named by its `fieldId` (ADR 0007), so renaming a Table or a Field leaves them in place.
- `deleteTable` of a Table that live Link Fields of other Tables point at is rejected with a `ZodError` at `["tableId"]` whose message names those Fields as `<Table Name>.<Field Name>`; the Document is unchanged. A Link of a Table to itself does not block deleting it. Deleting the Link Fields first, in the same schema batch if wanted, lets the Table go.
- Deleting a Link Field, or a Table that holds one, keeps its Links; undo brings them back exactly. Links of a deleted Link Field block nothing until that undo.
- `deleteRecord` removes the Record with its Values and its Links, in live and soft-deleted Fields alike, and changes no other Record; ids are never reused. Checked in order: a `ZodError`; an `UnknownIdError` for an id that is not a Record of the Table; a `ConflictError` of reason `version` for a stale `expectedVersion`; a `ConflictError` of reason `linked`, with the `recordId` and `touched` holding the first Record, by Table id, Field id and Record id, that holds a live Link to it. A live Link is one of a live Link Field of a live Table. The Record's own Link to itself, and Links held by Records the same batch deletes, do not refuse it. A Host application finds the holding Records with a Query by `includes` and clears their Links first (ADR 0017).
- In a batch, `deleteRecord` states the Version from before the batch, as `updateRecord` does, and deleting a Record created earlier in the batch is refused with reason `version`. A later Operation of the batch naming a deleted id is refused with an `UnknownIdError` at its path.
- After a delete, `read`, `updateRecord` and `deleteRecord` of its id reject with an `UnknownIdError`, no Query returns it, `id in` skips it, and a Link to it is refused as above.
- An undo that would leave a Link pointing at nothing is refused with a `ConflictError` of reason `undo`, naming the `seq` of the later entry in the way and what it touched; the Document is unchanged:
  - undo of `createRecord`, or redo of `deleteRecord`, of a Record that a live Link Field points at: the entry that last wrote that Link, touching the Record that holds it; a Link held by the Record itself, or by a Record the same entry removes, does not count;
  - undo that would write back a Link to a Record that is gone, and that the same entry does not bring back: the entry that removed the Record, touching it;
  - undo of `deleteField` of a Link Field, or of `deleteTable` of a Table holding one: when its target Table is not live, the entry that deleted that Table, touching it; when a Record it points at is gone, the entry that removed the Record, touching it;
  - undo of `createTable`, or of the undo that restored a Table, while live Link Fields of other Tables point at that Table: the entry that made those Link Fields live, touching them.
- A rename of a Name is an `ALTER TABLE … RENAME` in the same transaction as the Metadata change.
- Delete is soft: the Table or Column is renamed to an engine name starting with `_`, freeing its Name, and disappears from `schema()` and `recordSchema()`.

### Journal, `seq` and Revision (ADR 0010)

- Every Operation of either kind is appended to one Journal; `seq` is its `INTEGER PRIMARY KEY AUTOINCREMENT`.
- For Record Operations the Journal stores only the inverse: old Values of the changed Fields, the created `recordId`, or the deleted Record whole: its id, Values in every Column, Links in every Link Field, Version and Timestamps. Every entry also records what it touched.
- The Revision is stored in the Document, grows by exactly 1 with each schema Operation, is unchanged by Record Operations, and never decreases, not even on undo.
- `prune({ keepLast })` keeps the latest `keepLast` entries, ends undo of the dropped ones, and drops the Tables and Columns they soft-deleted. Neither counter resets.
- Undo is `{ type: "undo", seq }`, appended to the Journal like any other Operation; see [Reversibility](reversibility.md).

### Invariants reported by `checkInvariants()`

- Every Column holds a single SQLite storage class plus `NULL`.
- Every Link Field, live or soft-deleted, has its link table with exactly the expected Columns; no other link table exists; every Link of a live Link Field points from an existing Record of its Table to an existing Record of its live target Table, with no duplicates.
- Every soft-deleted Table or Field was soft-deleted by an entry still in the Journal.
- `seq` strictly increases.
- Across the Journal, the Revision grows by exactly 1 on each schema Operation and stays the same on each Record Operation; the Document's Revision equals the last entry's, or is not below it when the Journal is empty.
- Journal times never decrease along `seq`, and the Document's last time is not below the last entry's. For every Record of a live or soft-deleted Table, `created_at` ≤ `updated_at` ≤ the Document's last time, and while the entry whose `seq` is the Record's Version is in the Journal, `updated_at` equals that entry's time.

### Implemented by

| Guarantee                      | Parts                                                                                                                               |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| 1 Round-trip fidelity          | `createTable`, `createRecord`, `updateRecord`, `read`, `recordSchema`, `schema`, storage-class invariant, Name and Label validation |
| 2 Metadata and physical schema | `renameTable`, `deleteTable`, `addField`, `renameField`, `deleteField`, soft delete                                                 |
| 3 Operation atomicity          | one `BEGIN IMMEDIATE` transaction per Operation, `batch`                                                                            |
| 4 Schema conformance           | `recordSchema` and `read` follow the current Metadata after any Operation, record-conformance invariant                             |
| 5 Reversibility                | `seq` in every result, Journal of inverses and touches, undo, `ConflictError`, `prune`, soft-delete invariant                       |
| 6 Ordered changes              | `seq`, Revision, `expectedRevision`, Record Version, `expectedVersion`, undo conflicts by Version, Journal invariants               |
| 7 Identifier safety            | `sql` tag and `Sql` type for every statement, quoting of every identifier, Values only as bound parameters                          |
| 8 Referential integrity        | `link` Field type with `targetTableId`, Link Values, link tables, refusals that keep Links whole, Link invariant                    |
| 9 Record timestamps            | clock option, `Timestamp`, `created_at` and `updated_at` on every Record, `at` on Journal entries, time invariant                   |
| 10 Constrained text types      | `url` and `email` Field types, `Url`, `Email` and `CalendarDate` brands on reads                                                    |
| 12 Engine on Turso             | Turso driver, every call returns a `Promise`, one queue of calls per Document, Turso's own tables ignored by invariants             |
| 13 Queries                     | `Table.query`, the Query schema, `querySchemaOf`                                                                                    |
| 15 Record deletion             | `deleteRecord`, `ConflictError` of reason `linked`, undo of a delete                                                                |
| 16 Taken Names                 | `NameTakenError` for `createTable`, `addField`, `renameTable` and `renameField`, also inside a schema batch                         |

## Testing Decisions

- Tests call only the public interface above; none query SQLite directly. `checkInvariants()` is how a test sees the physical state.
- Each guarantee's property tests generate sequences of Operations and assert `checkInvariants()` is empty after each.
- Prior art: none yet.

## Out of Scope

Changing a Field's type, reordering Fields, Field options.
