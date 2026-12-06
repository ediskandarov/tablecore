# Conformance model test

Status: done
Part of: [Guarantee 4: Schema conformance](../schema-conformance.md)

## What to build

The spec's main property test, built on Guarantee 2's `fc.commands` model: add Record commands (`createRecord`, `updateRecord`, valid and invalid), schema and Record batches, and "close and open the Document again" on a temporary file. The model tracks known Records.

## Blocked by

- [01: recordConformance invariant and detection tests](01-record-conformance-invariant.md)

## Acceptance criteria

- [x] After every command, `checkInvariants()` is empty and every known Record read through `read` passes both `table.recordSchema()` and `recordSchemaOf` on that Table's Fields from `schema()`.
- [x] A Table handle opened before a schema change is used after it.
- [x] Existing Records have no Value in an added Field.
- [x] `bun run verify` passes.
