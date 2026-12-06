# physicalSchema invariant and detection tests

Status: ready-for-agent
Part of: [Guarantee 2: Metadata and physical schema consistency](../metadata-physical-consistency.md)

## What to build

The `physicalSchema` invariant in `checkInvariants()` as the spec defines it, over the Tables `createTable` makes today; soft-deleted objects come in ticket 04. Detection tests open the Document's temporary file directly with `bun:sqlite`, corrupt it, and assert `checkInvariants()` reports it. This is the spec's one exception to "public interface only".

## Blocked by

None (can start immediately).

## Acceptance criteria

- [ ] A missing SQL table, an extra user table, a missing Column, an extra Column and a Column with a declared type are each reported.
- [ ] A Column holding a wrong storage class is reported (Guarantee 1's `storageClass` invariant).
- [ ] `checkInvariants()` stays empty after every Operation in the existing tests.
- [ ] `bun run verify` passes.
