# addField tracer bullet

Status: ready-for-agent
Part of: [Guarantee 2: Metadata and physical schema consistency](../metadata-physical-consistency.md)

## What to build

`addField` end to end, and the scaffolding tickets 03 and 04 build on. `schemaOperation` gains `addField`, `Document.apply` gets one overload per Operation (CLAUDE.md, End-to-end types), Table handles read Metadata on every call to `apply`, `read` and `recordSchema()`, and a model-based property test with `fc.commands` drives schema Operations (valid and invalid) and "close and open the Document again" on a temporary file.

## Blocked by

None (can start immediately).

## Acceptance criteria

- [ ] After every command, `schema()` equals the model and `checkInvariants()` is empty.
- [ ] Existing Records have no Value in an added Field; Name and Label follow `createTable`'s rules; a taken Name is a `ZodError` at `["name"]`; an unknown `tableId` is an `UnknownIdError`.
- [ ] A Table handle opened before `addField` reads and writes the new Field.
- [ ] `types.test.ts` proves the `addField` overload and its result type.
- [ ] `bun run verify` passes.
