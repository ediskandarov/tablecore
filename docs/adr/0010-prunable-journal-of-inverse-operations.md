# One prunable Journal of inverse Operations, with a separate schema Revision

Every Operation, on the schema or on Records, is appended to one Journal in order, numbered by `seq`. How undo works, including with interleaved writes from several clients, is decided in Guarantee 5. For Record Operations the Journal holds only the inverse (the old Values of the changed Fields, or the `recordId` of a created Record), never a copy of the Record, so only overwritten data is duplicated. The Journal can be pruned up to a `seq`: undo before that point is no longer possible, and Tables and Fields soft-deleted before it are dropped physically. The schema Revision is a second counter that grows only with schema Operations and never decreases, not even on undo; clients pass it as `expectedRevision` to reject writes made against a stale schema, which Record Operations by other clients do not disturb.

## Considered Options

- Journal only for schema Operations: dropped, because reversible Record changes are worth the cost once the Journal can be pruned.
- One counter for both: dropped, because every Record write would then invalidate every other client's `expectedRevision`.
- Hard delete with `DROP TABLE` / `DROP COLUMN`: dropped, because soft delete makes undo cheap and pruning gives a clear moment for physical cleanup.
