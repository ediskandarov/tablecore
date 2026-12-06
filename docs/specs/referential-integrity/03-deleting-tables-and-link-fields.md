# Deleting Tables and Link Fields

Status: ready-for-agent
Part of: [Guarantee 8: Referential integrity](../referential-integrity.md)

## What to build

The schema lifecycle of Links, as the spec's last two "Refusals" and "Soft delete and prune" define it. `deleteTable` is rejected while live Link Fields of other Tables point at the Table. Deleting a Link Field, or a Table holding one, keeps its Links so undo brings them back, unless the target Table or a linked Record is gone by then, which is a Conflict. `prune` drops the link tables of Link Fields deleted in dropped entries.

## Blocked by

- 01: Link Field and Link Values

## Acceptance criteria

- [ ] `deleteTable` of a Table that live Link Fields of other Tables point at is rejected with a `ZodError` at `["tableId"]` naming those Fields; the Document is unchanged.
- [ ] A schema batch that deletes those Link Fields and then the Table succeeds.
- [ ] A Table with a Link to itself can be deleted.
- [ ] Undo of `deleteField` of a Link Field, or of `deleteTable` of a Table holding one, brings its Links back exactly.
- [ ] That undo is refused with `ConflictError` `reason: "undo"` when the target Table is not live or a linked Record is gone; the Document is unchanged.
- [ ] Links of a deleted Link Field block neither `deleteTable` of the target nor undo of `createRecord`.
- [ ] `prune` drops the link table of a Link Field deleted in a dropped entry, together with its Table or Field.
- [ ] `checkInvariants()` is empty after every case.
- [ ] `bun run verify` passes.
