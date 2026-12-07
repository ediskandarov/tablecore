# Delete the selected Records

Status: ready-for-agent
Part of: [Guarantee 14: TanStack Table adapter](../tanstack-table.md)

## What to build

`deleteOf(records)` in `@tablecore/tanstack-table`, as the spec's Interface and Deleting Records sections describe it: from a non-empty list of Records, as the host's row selection gives them, one Batch of `deleteRecord` with each Record's `id` and `version`, which the host sends with `table.apply`. It builds on Guarantee 15 ([Record deletion](../record-deletion.md)).

## Blocked by

None. Guarantee 15 is done.

## Acceptance criteria

- [ ] `deleteOf(records)` returns `{ type: "batch", operations: [...] }` with one `deleteRecord` per Record, in the order given, with `recordId` and `expectedVersion` from the Record's `id` and `version`; a list of one also gives a Batch.
- [ ] Applied with `table.apply`, it deletes exactly the listed Records; others are unchanged.
- [ ] Two Records linking each other are deleted by one `deleteOf`, and one undo brings both back.
- [ ] A stale Record is refused with `ConflictError` of reason `version`, a Record linked from outside the list with reason `linked`; the Document is unchanged.
- [ ] A Record listed twice throws a `ZodError` at `[i, "id"]` of its second position; a wrong `id` or `version` at `[i, "id"]` or `[i, "version"]`.
- [ ] The type test proves that `table.apply(deleteOf([a, b]))` compiles and returns a tuple of empty results, and that an empty list is a compile error.
- [ ] `deleteOf` is exported; `CLAUDE.md` describes the package with "delete of selected Records".
- [ ] `bun run verify` passes.
