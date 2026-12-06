# Model-based test of Links with undo, deletes and prune

Status: ready-for-agent
Part of: [Guarantee 8: Referential integrity](../referential-integrity.md)

## What to build

The proof of the whole Guarantee: the `fc.commands` model gains undo of Link writes, `deleteTable` and `deleteField` of Link Fields and target Tables, and `prune`, next to the Link Fields and writes from ticket 01. The model holds the expected list of every Link and predicts every refusal, so any sequence that leaves a Link pointing at nothing, or refuses what should apply, fails.

## Blocked by

- 02: Undo of Link writes and its Conflicts
- 03: Deleting Tables and Link Fields
- 04: Record batches with Links

## Acceptance criteria

- [x] The model predicts every Link Value read back and every refusal of the spec, including Conflicts on undo and the `deleteTable` rejection.
- [x] `checkInvariants()` is empty after every command.
- [x] The model test stays within its timeout.
- [ ] Guarantee 8's spec and tickets are marked `done`.
- [x] `bun run verify` passes.
