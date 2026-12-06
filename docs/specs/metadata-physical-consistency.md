# Guarantee 2: Metadata and physical schema consistency

Status: done

## Problem Statement

A Host application lets End users add, rename and delete Tables and Fields at runtime. Each change touches two places: the Metadata in `_tables` and `_fields`, and the real SQL tables and Columns. If they drift apart, a Field the schema lists has no Column, a deleted Field's Name stays taken, or a renamed Table leaves the old one behind, and the Document is silently corrupt.

## Solution

> Every live Table in `_tables` has its SQL table and every live Field in `_fields` its Column under the same Name; every soft-deleted one keeps its renamed table or Column until the Journal is pruned past its deletion; no other user table or Column exists.

The schema Operations `addField`, `renameTable`, `renameField`, `deleteTable` and `deleteField` from [Operations](operations.md) change Metadata and the physical schema in one transaction. `checkInvariants()` compares the two and reports every difference.

## User Stories

1. As a Host application developer, I want to add a Field to an existing Table, so that End users can extend their data.
2. As a Host application developer, I want to rename a Table or Field by its id, so that references survive the rename and the SQLite file stays readable.
3. As a Host application developer, I want to change only a Label without touching SQL, so that a caption change is cheap.
4. As a Host application developer, I want a deleted Table or Field to free its Name at once, so that End users can reuse it.
5. As a Host application developer, I want a deleted Table or Field to behave as unknown, so that no Operation reaches it by mistake.
6. As an End user, I want a Field I re-create under a deleted Field's Name to start empty, so that old Values do not reappear unasked.
7. As a Host application developer, I want an open Table handle to keep working after a schema change, so that I do not get SQL errors from a stale handle.
8. As an engine maintainer, I want `checkInvariants()` to report any difference between Metadata and the physical schema, so that tests and operators can detect corruption.
9. As an engine maintainer, I want tests proving `checkInvariants()` actually reports a corrupted file, so that an invariant check that always passes cannot hide a bug.

## Implementation Decisions

### Metadata

- A deleted Table or Field keeps its row in `_tables` or `_fields`, with its Name and Label, marked with the `seq` of the entry that deleted it (Guarantee 5), so `prune` knows when to remove it for good.
- A Name is unique among live Tables of the Document and live Fields of a Table only.

### Physical names

- A live Table or Column is named by its Name (ADR 0009).
- A soft-deleted Table is renamed to `_table_<tableId>`, a soft-deleted Column to `_field_<fieldId>`. They cannot collide with a Name, which starts with a letter.

### Operations

- **Deleted means unknown**: any Operation that addresses a deleted Table or Field by id, and `doc.table(deletedId)`, is rejected with `UnknownIdError`; its `kind` gains `"field"`. A Record Operation naming a deleted Field's Name is rejected with a `ZodError`, like any unknown Name.
- **Renames**:
  - `renameTable` and `renameField` need at least one of `name` and `label`, otherwise they are rejected with a `ZodError`.
  - A Name used by another live object is rejected with a `ZodError` at `["name"]`.
  - A deleted object's Name and the object's own current Name are accepted.
  - A Label-only rename does not touch SQL.
- **`addField`**:
  - `ALTER TABLE … ADD COLUMN` with no declared type.
  - Existing Records have no Value in the new Field, and there is no default.
  - Name and Label follow the same rules as `createTable`.
- **`deleteField`**:
  - The deleted Field's Values stay in `_field_<fieldId>` until pruning (Guarantee 5), and no write touches them.
  - A new Field with the same Name gets a new `fieldId`, a new Column and no Values.
  - Deleting a Table's last Field is allowed and leaves only `id`.
- **Table handles** read Metadata on every call to `apply`, `read` and `recordSchema()`. Guarantee 4 proves Records conform to it.

### Invariant `physicalSchema` in `checkInvariants()`

- Every live Table has an SQL table under its Name holding exactly `id`, one Column per live Field under its Name, and one `_field_<fieldId>` per soft-deleted Field.
- Every soft-deleted Table has its `_table_<tableId>`.
- No other user table exists; `_tables`, `_fields` and `sqlite_sequence` are the engine's.
- Every Column except `id` has no declared type (ADR 0005).

## Testing Decisions

- **Model-based property test** with `fc.commands`:
  - A plain model of Tables and Fields generates sequences of schema Operations, both valid and invalid, plus "close and open the Document again" on a temporary file.
  - After every step, `schema()` equals the model and `checkInvariants()` is empty.
- **Detection tests** are the one exception to "public interface only":
  - They open the same temporary file directly with `bun:sqlite` and corrupt it, for example with an extra Column, a renamed table, a Column with a declared type, or a wrong storage class.
  - They then assert that `checkInvariants()` reports it.
  - This also covers Guarantee 1's storage-class invariant.
- Prior art: the property tests of Guarantee 1.

## Out of Scope

Undo and `prune` (Guarantee 5), `seq`, Revision and `expectedRevision` (Guarantee 6), changing a Field's type, Field options and Links.
