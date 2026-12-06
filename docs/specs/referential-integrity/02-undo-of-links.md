# Undo of Link writes and its Conflicts

Status: ready-for-agent
Part of: [Guarantee 8: Referential integrity](../referential-integrity.md)

## What to build

Undo for Links, as the spec's "Versions and the Journal" and the first two "Refusals" define it. Undo of a Link write restores the old list and the Record's earlier Version. An undo of `createRecord` is refused while a live Link Field points at that Record, and an undo that would restore a Link to a Record that is gone is refused; both with a `ConflictError` of reason `undo` naming the entry in the way.

## Blocked by

- 01: Link Field and Link Values

## Acceptance criteria

- [ ] Undo of `createRecord` or `updateRecord` that wrote a Link restores the earlier list exactly, and the Record's earlier Version; undo of that undo redoes it.
- [ ] Undo of `createRecord` of a Record that a live Link Field points at is refused with `ConflictError` `reason: "undo"` and the `seq` of the entry that wrote the Link; the Document is unchanged.
- [ ] Undo that would restore a Link to a Record removed since is refused with `ConflictError` `reason: "undo"` and the `seq` of the entry that removed it; the Document is unchanged.
- [ ] Conflicts by Version on undo of Link writes work as for any other Field (Guarantee 6).
- [ ] `checkInvariants()` is empty after every case.
- [ ] `bun run verify` passes.
