# Guarantee 15: Record deletion

Status: done

## Problem Statement

An End user who adds a Record by mistake, or no longer needs one, cannot remove it: the engine has `createRecord` and `updateRecord` but no way to delete a Record. The only removal today is the undo of `createRecord`, which a Host application cannot offer as "delete this row", since it reverses one Journal entry rather than naming a Record, and stops working once the Journal is pruned. A grid built on tablecore therefore has no delete button, or deletes by hiding Records on its own, so other clients, Queries and Links still see them. And a Record that other Records link to raises the question Guarantee 8 answers for undo but not for a delete: what becomes of the Links that point at it.

## Solution

> A deleted Record is gone from every read: `read`, `updateRecord` and `deleteRecord` reject its id and no Query returns it. A Record that a live Link points at, other than its own or one held by a Record deleted in the same Batch, is not deleted; the Operation is refused with a Conflict. An Undo brings the Record back exactly: its id, every Value, its Links in order, its Version and its Timestamps.

`deleteRecord` is a new Record Operation on a Table, next to `updateRecord`, and states the Version it was based on. Several Records are deleted with a Batch of `deleteRecord`. A Record that other Records still link to is refused, never unlinked behind their backs (ADR 0017): the Host application finds the Records that hold such a Link with a Query by `includes` and clears those Links first.

## User Stories

1. As an End user, I want to delete a Record, so that a Table holds only what I need.
2. As an End user, I want to delete several selected Records at once, so that cleaning up a Table takes one action.
3. As an End user, I want deleting several Records to succeed or fail as a whole, so that I never end up with half of my selection deleted.
4. As an End user, I want a deleted Record to disappear from every view of the Table, so that nobody keeps working with it.
5. As an End user, I want to undo a delete and get the Record back exactly as it was, so that a delete by mistake costs nothing.
6. As an End user, I want an undone delete to bring back the Record's Links in their order, so that its relations are restored too.
7. As an End user, I want an undone delete to bring back the Record's creation and change times, so that its history stays true.
8. As an End user, I want to be stopped from deleting a Record that other Records link to, so that no Link silently loses an entry I did not touch.
9. As an End user, I want to be told which Record still links to the one I am deleting, so that I know where to clear the Link.
10. As an End user, I want to delete a Record that links only to itself, so that a self-reference never makes a Record undeletable.
11. As an End user, I want to delete two Records that link to each other in one action, so that a pair of related Records can go together.
12. As an End user, I want my delete refused when someone changed the Record after I saw it, so that I never delete what I have not seen.
13. As an End user, I want a Record deleted by someone else to be reported as missing when I try to change it, so that my edit does not land nowhere.
14. As an End user, I want a Link to a deleted Record refused when I write it, so that a Link never points at nothing.
15. As an End user, I want a new Record never to take the id of a deleted one, so that an old reference never points at a different Record.
16. As an End user, I want to delete a Record that a deleted Link Field still holds, so that Fields I removed do not block me.
17. As a Host application developer, I want `deleteRecord` with the Record's id and `expectedVersion`, so that a delete follows the same rules as an edit.
18. As a Host application developer, I want `deleteRecord` to return its `seq`, so that I can offer undo of exactly this delete.
19. As a Host application developer, I want deleting several Records to be a Batch of `deleteRecord`, so that I need no second shape for bulk deletes.
20. As a Host application developer, I want a refused delete of a linked Record to be a `ConflictError` of reason `linked` naming a Record that holds the Link, so that I handle it as I handle every other Conflict.
21. As a Host application developer, I want to find every Record that links to a Record with a Query by `includes`, so that I can show them before the End user clears their Links.
22. As a Host application developer, I want a stale `expectedVersion` refused with a `ConflictError` of reason `version`, so that I reload and ask again.
23. As a Host application developer, I want an unknown or deleted id refused with an `UnknownIdError`, so that a delete that lost a race is distinguishable from a Conflict.
24. As a Host application developer, I want `read`, `updateRecord` and a repeated `deleteRecord` of a deleted id to reject with `UnknownIdError`, so that every path treats it the same.
25. As a Host application developer, I want a Query by `id in` to skip deleted ids without an error, so that loading the labels of linked Records never fails on a stale id.
26. As a Host application developer, I want an update and a delete of one Record in one Batch to state the Version from before the Batch, so that a Batch works as it does for updates.
27. As a Host application developer, I want deleting a Record created earlier in the same Batch refused, as an update of it is, so that a Batch never relies on ids it made.
28. As a Host application developer, I want a refused Batch to leave the Document unchanged, so that I can retry it whole.
29. As a Host application developer, I want an undo of a delete refused when a Record it would link to is gone, so that the undo never restores a Link to nothing.
30. As a Host application developer, I want a redo of a delete refused when a Link to the Record has appeared since, so that a redo never leaves a Link to nothing.
31. As a Host application developer, I want a delete to leave the Revision unchanged, so that my columns stay valid.
32. As a Host application developer, I want the `deleteRecord` schema in `@tablecore/schema`, so that I check a delete in the browser before sending it.
33. As a Host application developer, I want `deleteRecord` to have its own `apply` overload and result type, so that the compiler catches a wrong field.
34. As an engine maintainer, I want the delete to keep every invariant `checkInvariants()` checks, so that a deleted Record leaves no Values, Links or Versions behind.
35. As an engine maintainer, I want an undone delete to restore the Record's Values in deleted Fields, so that undoing that `deleteField` later restores its Column whole.
36. As an engine maintainer, I want `deleteRecord` in the model-based test, so that deletes are checked after renames, deleted Fields and Tables, undo, prune and Queries.

## Implementation Decisions

### Operation

- `deleteRecord` is a Record Operation of one Table, applied with `table.apply`:

  | Operation      | Applied with  | Input                         | Result                         |
  | -------------- | ------------- | ----------------------------- | ------------------------------ |
  | `deleteRecord` | `table.apply` | `recordId`, `expectedVersion` | none; `seq` as every Operation |

- Its schema lives in `@tablecore/schema` next to `updateRecord`, with a branded `recordId` and a required `expectedVersion`; it has its own `apply` overload.
- It removes the Record's Row, its Values, its Links in every Link Field of its Table, and its Values and Links in that Table's soft-deleted Fields. Nothing marks a Record as deleted: the Journal entry holds what an undo needs.
- It leaves the Revision unchanged and changes no other Record: no Value, Version or Timestamp of another Record moves (ADR 0017).
- Ids are never reused (`AUTOINCREMENT`), so a deleted id never comes back except through undo.

### Refusals

Checked in this order; each leaves the Document unchanged:

- An invalid Operation: `ZodError` at its path.
- An id that is not a Record of the Table, never created or deleted: `UnknownIdError("record", id)`.
- A Version other than `expectedVersion`: `ConflictError` of reason `version`, as for `updateRecord`.
- A live Link pointing at the Record: `ConflictError` of a new reason `linked`, with the deleted `recordId` and `touched` holding the first Record that holds such a Link, ordered by Table id, Field id and Record id, as a `record` touch. A live Link is one of a live Link Field of a live Table. These do not refuse:
  - the Record's own Link to itself;
  - a Link of a soft-deleted Link Field, or of a Link Field of a soft-deleted Table: Guarantee 8 already refuses the later undo of that delete when the Record is gone;
  - a Link held by a Record that the same Batch deletes, wherever in the Batch.
- The `conflict` schema in `@tablecore/schema` gains the `linked` variant.

### Batch

- A Batch of Record Operations of one Table may hold `deleteRecord` among `createRecord` and `updateRecord`, applied in order as one, as Guarantee 3 defines.
- Every `deleteRecord` and `updateRecord` in a Batch states the Version the Record had before the Batch, as several updates of one Record already do.
- Deleting a Record created earlier in the same Batch is refused with reason `version`, as updating it is.
- Any Operation after a `deleteRecord` that names the deleted id, an update, a second delete or a Link to it, is refused with an `UnknownIdError` at its path in the Batch.

### Undo

- The Journal entry of `deleteRecord` holds as its inverse the Record's id, Values in every Column, live or soft-deleted, Links in every Link Field in order, Version, `created_at` and `updated_at`. It uses the actions the undo of `createRecord` already uses, in the other direction.
- Undo brings the Record back with all of these. Undo of that undo deletes it again.
- Undo is refused with a `ConflictError` of reason `undo` by the rules that exist (Guarantees 5, 6 and 8):
  - when a Record its Links point at is gone: the entry that removed that Record;
  - when its Table is not live: the entry that deleted the Table;
  - for the redo of a delete, when a live Link now points at the Record: the entry that wrote that Link.
- `prune` needs nothing new: a deleted Record lives only in the inverse of its entry and goes with it.

### Reads after a delete

- `read`, `updateRecord` and `deleteRecord` of a deleted id reject with `UnknownIdError("record", id)`, as for an id never created.
- A Query never returns a deleted Record; `id in` with a deleted id matches nothing and raises no error.
- A Link to a deleted id is refused with `UnknownIdError` at `["values", <Field Name>, <index>]`, as for any id that is not a live Record (Guarantee 8).

### Documents

- `operations.md` gains `deleteRecord` in the Operations table, the `linked` reason among the `ConflictError` reasons, the deletion rules in the Links section, and a row for Guarantee 15 under **Implemented by**. "Deleting Records" leaves its list of what is not an Operation yet.
- Guarantee 8's Out of Scope line "Deleting Records: no such Operation yet" points to this Guarantee.
- `GLOSSARY.md` already says that a Record lives until it is deleted, that its id is never reused, and that a delete of a linked Record is a Conflict. ADR 0017 records why there is no cascade.

## Testing Decisions

- A good test drives the engine through the public interface in [Operations](operations.md) on Turso: `table.apply`, `doc.apply`, `read`, `query`, `schema()` and `checkInvariants()`. It asserts what a Host application observes, never the SQL or the internal actions a delete runs.
- **A deleted Record is gone**: a property test builds Tables with Fields of every Field type and Links, to another Table and to their own, writes arbitrary Records, and deletes any Record no live Link points at. Then `read`, `updateRecord` and `deleteRecord` of its id reject with `UnknownIdError`, no Query returns it, a Link to it is refused, the next `createRecord` gets a new id, and `checkInvariants()` is empty. Prior art: `records.test.ts`, `link.test.ts`.
- **Refusals**: a stale `expectedVersion` gives reason `version`; a live incoming Link gives reason `linked` naming the first holder by Table, Field and Record id; an unknown id gives `UnknownIdError`. After each, the Document is unchanged. Examples cover a Link to itself, a Link in a deleted Link Field and in a deleted Table, and two Records linking each other deleted in one Batch.
- **Undo and redo**: undo of a delete brings back the id, every Value, the Links in order, the Version and both Timestamps; redo deletes again. An example deletes a Link Field, then a Record holding Values in it, undoes the delete and then the `deleteField`, and gets the Field's Values back. Undo is refused when a Record its Links point at is gone, and redo when a Link to it has appeared. Prior art: `undo.test.ts`, `link-undo.test.ts`.
- **Batch**: update then delete of one Record; create then delete; delete then update; a Link to the Record added earlier in the same Batch; each with the outcome above and an unchanged Document when refused. Prior art: `batch.test.ts`.
- **Model-based test**: the `fc.commands` model gains a `deleteRecord` command, with the model refusing linked Records the same way, so deletes are checked among renames, deleted Fields and Tables, undo, prune and Queries. Prior art: `model.test.ts`.
- **Schema agreement**: the `deleteRecord` schema from `@tablecore/schema` accepts and rejects the same Operations as the engine. Prior art: `agreement.test.ts`.
- **Types**: `types.test.ts` proves that `deleteRecord` has its own overload returning an empty result, takes a branded `recordId` and a required `expectedVersion`, and rejects extra properties with `@ts-expect-error`.
- The whole suite runs on Turso (Guarantee 12).

## Out of Scope

- Removing Links to a deleted Record from the Records that hold them (cascade): refused instead (ADR 0017); a later Guarantee may add it.
- A `deleteOf` in the TanStack Table adapter: [ticket 02 of Guarantee 14](tanstack-table/02-delete-of.md).
- Deleting by a filter or a Query, rather than by id.
- Telling a deleted id from one never created.
- A recycle bin, or restoring a delete after its entry is pruned.
- Batches across several Tables.

## Further Notes

- The decisions come from the grilling of `deleteRecord`; ADR 0017 records why a linked Record is refused rather than unlinked.
- Guarantee 8's statement already covers the refusal: "No Operation and no Undo leaves a Link pointing at a Record or Table that is gone; one that would is refused."
- `deleteTable` refuses incoming Links with a `ZodError`, because it depends on the schema alone; `deleteRecord` refuses with a `ConflictError`, because it depends on Records that change while a client is not looking.
