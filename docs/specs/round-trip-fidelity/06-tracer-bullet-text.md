# Tracer bullet: text round-trip

Status: ready-for-agent
Part of: [Guarantee 1: Round-trip fidelity](../round-trip-fidelity.md)

## What to build

The thinnest end-to-end path of the [public interface](../operations.md) for one Field type, `text`: `@tablecore/schema` exports `fieldType`, `fieldValue.text`, `name`, `label`, `schemaOperation` (only `createTable`) and `recordOperation` (`createRecord`, `updateRecord`). `@tablecore/engine` exports `openDocument` with `doc.apply(createTable)`, `doc.schema()`, `doc.table(id)`, `doc.checkInvariants()` (storage-class invariant only), `doc.close()`, and `table.apply`, `table.read`, `table.recordSchema()`. `bun:sqlite` sits behind a thin adapter; Metadata lives in `_tables` and `_fields`; DDL and Metadata change in one transaction. In G1 `apply` returns `{ result }` only: no Journal, `seq` or Revision yet.

Number, checkbox and date may be declared in `fieldType` but their `fieldValue` schemas and storage come in tickets 07–09.

## Blocked by

None (can start immediately).

## Acceptance criteria

- [ ] Property test from the spec's Testing Decisions passes for `text` through the public interface only.
- [ ] `''`, whitespace and NFD text read back exactly; lone surrogates and non-strings are rejected with a `ZodError` naming the Field and the Record is unchanged.
- [ ] `null` clears a Value; a Field never written has no Value, distinct from `''`.
- [ ] `updateRecord` leaves Fields missing from `values` unchanged; unknown Field names are rejected (strict schema).
- [ ] An unknown `tableId` or `recordId` throws an error distinct from `ZodError`.
- [ ] `checkInvariants()` is empty after every Operation in the tests.
- [ ] `bun run verify` passes.
