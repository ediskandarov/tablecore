# Guarantee 8: Referential integrity

Status: done

## Problem Statement

End users of a business tool connect their data: a task belongs to a project, an order lists its products, a person is tagged with skills. Today a Host application can only store such a connection as a number in a number Field. Nothing checks that the Record exists, nothing keeps the connection when a Table is renamed, and an undo or a deleted Table silently leaves numbers that point at nothing. An End user may also decide at any moment that a connection should hold several Records instead of one.

## Solution

> A Link Value reads back as exactly the list of Records last written, in that order, and every Record in it is a live Record of the Link's target Table. No Operation and no Undo leaves a Link pointing at a Record or Table that is gone; one that would is refused.

A Link is a new Field type. Its Value is an ordered list of `recordId`s of one target Table, which may be the Link's own Table. Every Link is a list from the start (ADR 0007). Links are one-way: only the Table that holds the Link Field sees it, and only its Records change when a Link Value changes.

## User Stories

1. As an End user, I want to connect a Record to Records of another Table, so that my data reflects how things relate.
2. As an End user, I want a Link to hold several Records at any time, so that I never have to rebuild a Field when one connection becomes many.
3. As an End user, I want the Records in a Link to keep the order I put them in, so that a ranked or sequenced list stays as I arranged it.
4. As an End user, I want to connect Records of a Table to other Records of the same Table, so that I can model parents, predecessors or duplicates.
5. As an End user, I want to clear a Link, so that a Record can stop pointing at anything.
6. As an End user, I want a Link to keep working when either Table or the Link Field is renamed, so that renaming never breaks my connections.
7. As an End user, I want to be told when deleting a Table would break Links from other Tables, so that I decide what happens to them instead of losing them silently.
8. As an End user, I want an undo that would leave a Link pointing at nothing to be refused, so that undo never corrupts my data.
9. As an End user, I want my edit of a Link to conflict when someone else changed the same Record since I read it, so that I never overwrite their work unknowingly.
10. As an End user, I want to undo a change to a Link, so that a wrong connection is not final.
11. As a Host application developer, I want to add a Link Field with `addField`, naming its target Table by id, so that Links are created like any other Field.
12. As a Host application developer, I want to include a Link to an existing Table in `createTable`, so that a Table with its Links is created in one Operation.
13. As a Host application developer, I want a Link Value to be an array of `recordId`s on write and on read, so that I need no extra lookups to save or show it.
14. As a Host application developer, I want a Link to a Record that does not exist rejected with an `UnknownIdError` naming the Field and position, so that I can show which entry is wrong.
15. As a Host application developer, I want duplicate `recordId`s in a Link rejected rather than removed, so that what I send is what is stored.
16. As a Host application developer, I want `null` to clear a Link and read back as an empty list, so that clearing works the same for every Field type and a Link always reads as a list.
17. As a Host application developer, I want `updateRecord` to replace the whole list, so that a write states the full intended Value and `expectedVersion` protects it.
18. As a Host application developer, I want writing a Link to change only the Version of the Record that holds it, so that linked Records do not start conflicting with unrelated writes.
19. As a Host application developer, I want `schema()` to show each Link Field's target Table, so that I can build pickers for it.
20. As a Host application developer, I want `recordSchema()` to describe a Link Value, so that the client validates it before sending.
21. As a Host application developer, I want the compiler to type a Link Value as a list of `RecordId`, so that a plain number or a single id does not compile.
22. As a Host application developer, I want a refused undo to come back as a `ConflictError` with reason `undo` and the `seq` of the entry in the way, so that I can tell the End user what blocks it.
23. As a Host application developer, I want a Record batch to accept Links to Records that existed before the batch, so that importing Records with Links into existing data is atomic.
24. As a Host application operator, I want pruning to remove the Links of a Link Field deleted in a dropped entry, so that deleted data is finally removed.
25. As an engine maintainer, I want an invariant that every Link Field has its link table and every Link points at an existing Record, so that any broken Link fails the build.
26. As an engine maintainer, I want a model-based test with Links, undo, deletes and prune, so that sequences nobody thought of are checked.

## Implementation Decisions

### Field type and Metadata

- `fieldType` gains `link`. A Link Field carries `targetTableId`, the id of a live Table, which may be its own Table. Field input and Field Metadata become a union on `fieldType`, so only a Link has `targetTableId`, and `schema()` shows it.
- `createTable` may contain a Link Field only to a Table that already exists. A Link of a Table to itself is added with `addField` after the Table exists.
- The target is fixed for the life of the Field.

### Value and Normalization

- A Link Value is an array of `recordId`s, as written and as read.
- Order is kept as written. Duplicates are rejected. `null` is accepted and normalized to `[]`; no Links reads as `[]`, never `null`. These are recorded next to the other Normalizations of Guarantee 1.
- `createRecord` writes a list; `updateRecord` replaces the whole list. There is no Operation that adds or removes one entry. No limit on the length of the list.
- A `recordId` that is not a live Record of the target Table is rejected with an `UnknownIdError` whose path is `["values", <Field Name>, <index>]`, and inside a batch is prefixed with `["operations", i]`.
- In a batch, a Link may point only at Records that existed before the batch (Guarantee 3), even in the Link's own Table.

### Storage (ADR 0007)

- Each Link Field has a link table with an Engine name built from its `fieldId`, holding the Record that holds the Link, the target Record and the position. The Table that holds the Link has no Column for it.
- Renaming a Table or a Field does not touch the link table.
- No SQLite `REFERENCES` constraints on link tables: the engine checks Links on every write and undo, and the invariant checks the result.

### Versions and the Journal

- Writing a Link changes the Version of the Record that holds it, and nothing else. Linked Records keep their Versions.
- The Journal stores the old list as the inverse of a Link write, so undo restores it exactly; Conflicts by Version work as in Guarantee 6.

### Refusals

- **Undo of `createRecord`** of a Record that a live Link Field points at: `ConflictError` with reason `undo` and the `seq` of the later entry that wrote that Link. Links held by the Record itself, or by Records the same entry deletes, do not refuse it.
- **Undo that would restore a Link to a Record that is gone**, and that the same entry does not bring back: `ConflictError` with reason `undo` and the `seq` of the later entry that removed it.
- **Undo of `deleteField` of a Link Field, or of `deleteTable` of a Table holding one,** when its target Table is not live or a Record it points at is gone: `ConflictError` with reason `undo`. Links of a deleted Link Field do not block anything while it is deleted, not even an undo that brings back a Record holding one; the check happens at undo of the delete. For every refusal over a gone Record, the `seq` named is that of the later entry in effect that removed the Record; when the Record was removed before the undone entry, it is the later entry that made the Link Field or its Table live again, or else the later entry that brought back the Link to it. Such an entry always exists, so a refusal never fails to name one.
- **`deleteTable` of a Table that live Link Fields of other Tables point at**: rejected with a `ZodError` at `["tableId"]` naming those Fields, not with an error class of its own as a taken Name is with `NameTakenError`. The Host application deletes those Link Fields first, in the same schema batch if it wants one Operation. A Link of a Table to itself does not block deleting that Table.
- **Undo of `createTable`, or of an undo that restored a Table,** while live Link Fields of other Tables point at it: `ConflictError` with reason `undo` and the `seq` of the later entry that made such a Link Field live.

### Soft delete and prune

- `deleteField` of a Link Field and `deleteTable` of a Table holding one keep the link table, as soft delete keeps Columns (Guarantee 2). Undo brings the Links back.
- `prune` drops the link table of a Link Field that a dropped entry deleted, together with the Table or Field.

### Invariant

- `checkInvariants()` gains a Link invariant:
  - every Link Field, live or soft-deleted, has its link table with exactly the expected Columns;
  - every live Link Field's target Table is live;
  - no other link table exists;
  - every Link of a live Link Field points from an existing Record of its Table to an existing Record of its target Table, with no duplicates.

### Interface

- `operations.md` gains `link` in `fieldType`, `targetTableId` on Link Fields, and the Link Value in `read`, `createRecord`, `updateRecord` and `recordSchema`.
- End-to-end types: a Link Field's Value is typed as `RecordId[]` on write and read, derived from the Zod schema like every other Field type.

## Testing Decisions

- Test through the public interface ([Operations](operations.md)): `doc.apply`, `table.apply`, `read`, `schema()`, `recordSchema()`, `checkInvariants()`. A good test asserts what a Host application can observe, never the link table directly.
- **Model-based test**: the existing `fc.commands` model gains Link Fields (including Links of a Table to itself), Link writes, undo, `deleteTable`, `deleteField` and `prune`. The model holds the expected list for each Link, and `checkInvariants()` is empty after every command.
- **Normalization**: a property test per rule: order kept, duplicates rejected, `null` reads as `[]`, unknown and foreign `recordId`s rejected with the path, a rejected write changes nothing.
- **Refusals**: one property test per refusal above, each asserting the error and that the Document is unchanged.
- **Versions**: writing a Link changes only the holding Record's Version; undo of a Link write restores the list and the Version.
- **Batches**: a Record batch with Links behaves like its Operations one by one (prior art: the batch tests of Guarantee 3); a Link to a Record created in the same batch is rejected.
- **Detection test**: `corruptDocument` breaks a link table (a missing table, an extra Column, a Link to a missing Record), and `checkInvariants()` reports it. This is the existing exception to "public interface only" (Guarantee 2).
- **Types**: `types.test.ts` proves `RecordId[]` on write and read with `expectTypeOf`, and rejects a plain number, a single id and a missing `targetTableId` with `@ts-expect-error`.

## Out of Scope

- Two-way Links, where the target Table gets a Field of its own and both sides change together: a later Guarantee.
- Batches across several Tables, including Links to Records created in the same batch: a later Guarantee.
- Limiting a Link to one Record: a constraint on top of the same storage, later.
- `RecordId` branded by Table, so an id of one Table never stands in for another's.
- Lookups, rollups and formulas over Links.
- Changing a Link's target Table, or converting a Field to or from a Link.
- Deleting Records: [Guarantee 15, Record deletion](record-deletion.md), which refuses a delete of a Record that a live Link points at.

## Further Notes

- The batch rule of Guarantee 3 and its Out of Scope line about writes across several Tables now point at the later Guarantee for batches across Tables.
- `checkInvariants()` keeps reporting physical-schema problems for Tables; the Link invariant is separate so a violation names the Link Field.
