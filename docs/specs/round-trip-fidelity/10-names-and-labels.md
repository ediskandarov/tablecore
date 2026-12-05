# Name and Label validation

Status: ready-for-agent
Part of: [Guarantee 1: Round-trip fidelity](../round-trip-fidelity.md)

## What to build

Full Name and Label rules from [Operations](../operations.md) and ADR 0009 for `createTable` and its Fields. Name: `^[a-z][a-z0-9_]*$`, at most 64 characters, never `id` or `sqlite_*`, unique among live Tables of the Document and among Fields of one Table. Label: required, stored as given, rejected if empty, whitespace-only, longer than 255 characters, or containing control characters or lone surrogates. A rejected `createTable` leaves the Document unchanged.

## Blocked by

- [06: Tracer bullet: text round-trip](06-tracer-bullet-text.md)

## Acceptance criteria

- [ ] Property tests: generated valid Names and Labels round-trip through `doc.schema()` exactly; generated invalid ones are rejected with a `ZodError` naming the path.
- [ ] A duplicate Table Name, or a duplicate Field Name within one `createTable`, is rejected and `doc.schema()` is unchanged.
- [ ] `checkInvariants()` is empty after every Operation.
- [ ] `bun run verify` passes.
