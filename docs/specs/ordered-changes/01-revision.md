# Revision and expectedRevision

Status: ready-for-agent
Part of: [Guarantee 6: Ordered changes](../ordered-changes.md)

## What to build

The Revision as the spec's "Revision" section defines it: stored in the Document, returned by `schema()` and in every `doc.apply` result, and an optional `expectedRevision` on `doc.apply` and `table.apply` refused with `ConflictError` `reason: "revision"`. Add the `seq` and Revision invariants to `checkInvariants()`, with detection tests, and make the `fc.commands` model track the Revision.

## Blocked by

None (can start immediately).

## Acceptance criteria

- [ ] The Revision grows by 1 per schema Operation, per schema batch and per undo of a schema Operation; Record Operations and their undos leave it alone.
- [ ] A stale `expectedRevision` is refused with a Conflict carrying the current Revision, and changes nothing.
- [ ] Detection tests show a broken `seq` order and a wrong Revision are reported.
- [ ] `types.test.ts` proves `revision` in `schema()` and `doc.apply` results, and the `expectedRevision` option.
- [ ] `bun run verify` passes.
