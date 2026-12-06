# renameTable and renameField

Status: ready-for-agent
Part of: [Guarantee 2: Metadata and physical schema consistency](../metadata-physical-consistency.md)

## What to build

`renameTable` and `renameField` per the spec's rename rules, added to the model-based test from ticket 02. A Name rename is `ALTER TABLE … RENAME` in the same transaction as the Metadata change; a Label-only rename touches no SQL.

## Blocked by

- [02: addField tracer bullet](02-add-field.md)

## Acceptance criteria

- [ ] Neither `name` nor `label` is a `ZodError`; a Name taken by another live object is a `ZodError` at `["name"]`; the object's own current Name is accepted.
- [ ] Values survive a rename and read back under the new Name; a handle opened before the rename follows it.
- [ ] The model-based test covers renames; `schema()` equals the model and `checkInvariants()` is empty after every command.
- [ ] `bun run verify` passes.
