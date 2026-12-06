# Undo conflicts by Version

Status: ready-for-agent
Part of: [Guarantee 6: Ordered changes](../ordered-changes.md)

## What to build

The spec's "Conflict" and "Undo stacks" sections for undo: undo of a Record Operation conflicts by Version instead of Guarantee 5's per-Field touch, undo gives the Record back its earlier Version and redo the entry's, and undo that removes a Table or Field conflicts when any Record of it has a later Version. Schema touches stay. Update the `fc.commands` model's independent oracle, and amend [Reversibility](../reversibility.md) (Conflict section, user story 4) to match ADR 0012.

## Blocked by

- [02: Record Version and expectedVersion](02-record-version.md)

## Acceptance criteria

- [ ] Undo of a Record Operation is refused with `reason: "undo"` once any later entry in effect changed the Record, even another Field.
- [ ] A test plays cmd+z, cmd+z, cmd+shift+z with a host-side stack of `seq` and both changes are undone and redone.
- [ ] Undo of `addField` or `createTable` is refused when a Record of the Table has a later Version.
- [ ] Per-Field touch bookkeeping for Records that is no longer needed is removed.
- [ ] `bun run verify` passes.
