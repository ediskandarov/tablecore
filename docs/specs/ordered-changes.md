# Guarantee 6: Ordered changes

Status: done

## Problem Statement

The tool is for businesses, where every change must be explicit. Today two employees can open the same Record, each change it, and the second save silently overwrites the first: last write wins. A client holding an old schema can write a Value into a Field that has since been renamed and whose Name now belongs to another Field. And an undo of a Record can still go through after someone else changed another Field of it, so a user can lose sight of what they are undoing.

## Solution

> `seq` strictly increases; the Revision grows by exactly 1 with every schema Operation and never decreases; every Record has a Version, the `seq` of the Journal entry in effect that last changed it; an Operation with a stale `expectedRevision` or `expectedVersion` is refused with a Conflict and changes nothing.

Every Record carries a Version, and every `updateRecord` states the Version it was based on (ADR 0012). The schema carries a Revision, and any `apply` may state the Revision it expects. Undo of a Record Operation conflicts by Version, which replaces Guarantee 5's per-Field touch for Records.

## User Stories

1. As an employee, I want my save refused when a colleague changed the same Record after I opened it, so that I never overwrite their work without knowing.
2. As an employee, I want a refused save to tell me the Record's current Version, so that the Host application can reload it and show me what changed.
3. As a Host application developer, I want every Record I read to carry its Version, so that I can send it back with my next write.
4. As a Host application developer, I want `expectedVersion` required on every `updateRecord`, so that no write in my application can be blind by accident.
5. As a Host application developer, I want `createRecord` and `updateRecord` to return the new Version, so that I can keep editing without reading the Record again.
6. As a Host application developer, I want to update the same Record twice in one batch by stating the Version it had before the batch, so that I do not need to know Versions the batch has not produced yet.
7. As a Host application developer, I want to state the Revision my client's schema was built from on any `apply`, so that a write against a renamed or deleted Field is refused rather than landing in the wrong Field.
8. As a Host application developer, I want Record writes by other clients to leave the Revision alone, so that they do not invalidate my schema.
9. As a Host application developer, I want `schema()` and every `doc.apply` to return the Revision, so that I know when to read the schema again.
10. As a Host application developer, I want one `ConflictError` with a reason for a stale Revision, a stale Version and a refused undo, so that I handle "someone changed it first" in one place.
11. As an End user, I want cmd+z twice to undo my last two changes, and cmd+shift+z to redo them, so that undo behaves the way I know from other tools.
12. As an End user, I want an undo refused when someone else changed the Record after me, so that undo never hides another person's change.
13. As an End user, I want undoing an added Field or a created Table refused once others have written into it, so that their data is not removed with my undo.
14. As an engine maintainer, I want `checkInvariants()` to check `seq`, Revision and Versions against the Journal, so that tests and operators detect a broken order.

## Implementation Decisions

### Revision

- Stored in the Document. It grows by 1 with each schema Operation, by 1 with a schema batch as a whole, and by 1 with an undo of a schema Operation. It never decreases.
- Record Operations and undos of Record Operations leave it unchanged.
- `schema()` returns `revision`; every `doc.apply` result carries `revision` next to `seq` and `result`.
- `expectedRevision` is an optional option of `doc.apply` and `table.apply`. A mismatch refuses the Operation with a Conflict before anything is written.

### Version

- A Record's Version is the `seq` of the Journal entry in effect that last changed it. For a new Record it is the `seq` of its `createRecord`.
- `read()` and `recordSchema()` include `version` next to `id`. `version` becomes a reserved Name like `id` (ADR 0009). Writes never take `version` in `values`.
- `updateRecord` requires `expectedVersion`. A mismatch refuses it with a Conflict. `createRecord` takes none.
- `createRecord` returns `{ recordId, version }`; `updateRecord` returns `{ version }`.
- In a batch, `expectedVersion` is compared with the Record's Version before the batch, so two updates of the same Record in one batch both state that Version. After the batch the Record's Version is the batch's `seq`. A Record created earlier in the same batch has no Version before it, so updating it in that batch is refused with a Conflict.
- An undo gives a Record back the Version it had before the undone entry; redo gives back the entry's Version. Versions can therefore return to an earlier value, but only together with the same content.

### Conflict

- One `ConflictError` with `reason: "revision" | "version" | "undo"`, carrying the current Revision or Version, or the `seq` of the conflicting entry for an undo. Inside a batch its `path` starts with `["operations", i]`, like other errors.
- **Undo of a Record Operation** with `seq` N is refused unless every Record it changed still has Version N. This replaces Guarantee 5's per-Field touch for Records and is coarser: any later change to the Record blocks it (ADR 0012). An Operation and its undo cancel out on their own, because the undo restores the Version.
- **Undo that removes a Table or Field**, the undo of `createTable` or `addField` and the redo of a delete, is refused when any Record of that Table has a Version later than the undone entry.
- **Undo of a schema Operation** otherwise keeps Guarantee 5's rule: a later entry in effect touched the same Table or Field, or took a Name it would restore.
- Guarantee 5's spec, its user story 4 and its Conflict section are amended when this guarantee is done.

### Undo stacks

- The engine has no "undo latest". The Host application keeps its own undo and redo stacks of `seq`: cmd+z undoes the top `seq` of its undo stack, not the undo it just made.

### Invariants in `checkInvariants()`

- `seq` strictly increases.
- Across the Journal, the Revision grows by exactly 1 on each schema entry and stays the same on each Record entry; the Document's Revision equals the last entry's, or is not below it after pruning.
- Every live Record's Version is the `seq` of a Journal entry still in the Journal that changed it, or is older than every entry kept after pruning; it is never above the last `seq` issued.

## Testing Decisions

- Tests use the public interface: `doc.apply` and `table.apply` with `expectedRevision` and `expectedVersion`, `read`, `recordSchema()`, `schema()` and `checkInvariants()`.
- The `fc.commands` model of Guarantees 2, 4 and 5 tracks the Revision and every Record's Version from its own state and predicts every Conflict. After every command, stale `expectedRevision` and `expectedVersion` writes are refused and change nothing, and `checkInvariants()` is empty.
- A test plays the cmd+z, cmd+z, cmd+shift+z sequence with a host-side stack and checks both changes are undone and redone.
- Detection tests corrupt the Journal or a Record's Version through `bun:sqlite`, as Guarantee 2 allows, and assert the new invariants report it.
- `types.test.ts` proves `expectedVersion` is required on `updateRecord`, `version` is in read Records and results, and `revision` is in `schema()` and `doc.apply` results.

## Out of Scope

- Fetching the schema Operations since a Revision: clients read `schema()` again when the Revision changes.
- Merging concurrent changes to one Record: a stale write is refused, never merged.
- An "undo latest" command in the engine.
- Migrating Document files created before this guarantee.

## Further Notes

- The Version is the `seq` rather than a counter, so that undo, undo of one's own changes does not conflict with the first undo (ADR 0012).
