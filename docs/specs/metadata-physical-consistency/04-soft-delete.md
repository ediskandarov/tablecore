# deleteTable and deleteField

Status: ready-for-agent
Part of: [Guarantee 2: Metadata and physical schema consistency](../metadata-physical-consistency.md)

## What to build

Soft delete per the spec: the `deleted` mark in Metadata, `_table_<tableId>` and `_field_<fieldId>`, "deleted means unknown" with `UnknownIdError` gaining `kind: "field"`, Names freed at once, and `physicalSchema` extended to soft-deleted objects. Added to the model-based test from ticket 02.

## Blocked by

- [01: physicalSchema invariant and detection tests](01-physical-schema-invariant.md)
- [02: addField tracer bullet](02-add-field.md)

## Acceptance criteria

- [ ] Any Operation on a deleted Table or Field, and `doc.table(deletedId)`, is an `UnknownIdError`.
- [ ] A deleted Name can be reused at once; a re-created Field gets a new `fieldId` and no Values.
- [ ] Deleting a Table's last Field is allowed.
- [ ] A detection test shows a missing `_table_<id>` or `_field_<id>` is reported.
- [ ] The model-based test covers deletes; `schema()` equals the model and `checkInvariants()` is empty after every command.
- [ ] `bun run verify` passes.
