# Record Version and expectedVersion

Status: ready-for-agent
Part of: [Guarantee 6: Ordered changes](../ordered-changes.md)

## What to build

The Version as the spec's "Version" section defines it: `version` in `read()` and `recordSchema()`, `version` reserved as a Name, `expectedVersion` required on `updateRecord` and refused with `ConflictError` `reason: "version"`, `version` in `createRecord` and `updateRecord` results, and batches comparing with the Version before the batch. Add the Version invariant with a detection test, and make the `fc.commands` model track every Record's Version.

## Blocked by

None (can start immediately).

## Acceptance criteria

- [ ] A Record's Version is the `seq` of the entry in effect that last changed it.
- [ ] A stale `expectedVersion` is refused with a Conflict carrying the current Version, and changes nothing.
- [ ] Two updates of one Record in a batch both state the Version before the batch; afterwards the Version is the batch's `seq`.
- [ ] A detection test shows a wrong Version is reported.
- [ ] `types.test.ts` proves `expectedVersion` is required and `version` is in Records and results.
- [ ] `bun run verify` passes.
