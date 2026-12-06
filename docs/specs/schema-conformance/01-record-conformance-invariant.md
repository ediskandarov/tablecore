# recordConformance invariant and detection tests

Status: ready-for-agent
Part of: [Guarantee 4: Schema conformance](../schema-conformance.md)

## What to build

The `recordConformance` invariant in `checkInvariants()` as the spec defines it: every row of every live Table decodes and passes that Table's `recordSchema()`, reported as `{ invariant: "recordConformance", tableId, recordId, issues }`. Detection tests follow Guarantee 2's pattern: they corrupt a row through `bun:sqlite` so its storage class stays right but its Value is wrong, and assert the violation.

## Blocked by

None (can start immediately).

## Acceptance criteria

- [ ] A checkbox Column holding `2` and a date Column holding `"nope"` are each reported, with `tableId`, `recordId` and the Zod issues.
- [ ] Rows of soft-deleted Tables and Values in soft-deleted Columns are not checked.
- [ ] `checkInvariants()` stays empty after every Operation in the existing tests.
- [ ] `bun run verify` passes.
