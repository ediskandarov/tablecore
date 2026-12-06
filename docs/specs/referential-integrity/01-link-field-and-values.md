# Link Field and Link Values

Status: ready-for-agent
Part of: [Guarantee 8: Referential integrity](../referential-integrity.md)

## What to build

The `link` Field type end to end, as the spec's "Field type and Metadata", "Value and Normalization", "Storage", "Versions and the Journal" (writes only) and "Invariant" sections define it. A Host application adds a Link Field with `addField` or inside `createTable` (to an existing Table), sees its `targetTableId` in `schema()`, writes and reads Link Values as lists of `recordId`s through `createRecord`, `updateRecord` and `read`, and validates them with `recordSchema()`. Each Link Field has its own link table. The compiler types a Link Value as `RecordId[]`. The `fc.commands` model gains Link Fields, including Links of a Table to itself, and Link writes.

## Blocked by

None (can start immediately).

## Acceptance criteria

- [x] `addField` and `createTable` accept a Link Field with the `targetTableId` of a live Table; `createTable` rejects a Link to a Table that does not exist; a Link of a Table to itself works through `addField`.
- [x] `schema()` shows `targetTableId` on Link Fields only.
- [x] A Link Value reads back in the order written; duplicates are rejected; `null` and no Links read as `[]`.
- [x] A `recordId` that is not a live Record of the target Table is rejected with an `UnknownIdError` at `["values", <Field Name>, <index>]`, and the Document is unchanged.
- [x] Writing a Link changes the Version of the holding Record only.
- [x] Renaming either Table or the Link Field keeps every Link.
- [x] `checkInvariants()` reports the Link invariant; a detection test breaks a link table (missing table, extra Column, Link to a missing Record) and sees each reported.
- [x] `types.test.ts` proves `RecordId[]` on write and read, and rejects a plain number, a single id and a missing `targetTableId`.
- [x] Guarantee 1's Normalization table lists the Link rules; `operations.md` describes the Link Field and Value.
- [x] `bun run verify` passes.
