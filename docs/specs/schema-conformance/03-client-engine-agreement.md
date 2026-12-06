# Client and engine agree

Status: ready-for-agent
Part of: [Guarantee 4: Schema conformance](../schema-conformance.md)

## What to build

A property test that, for any generated set of Fields, `recordSchemaOf` applied to the Fields from `schema()` (the client) and `table.recordSchema()` (the engine) accept and reject the same generated Values, and that every Value the engine accepts through `apply` passes the client's schema when read back.

## Blocked by

None (can start immediately).

## Acceptance criteria

- [ ] Both schemas agree on accept or reject for generated valid and invalid Records, including unknown Field Names and `id`.
- [ ] `bun run verify` passes.
