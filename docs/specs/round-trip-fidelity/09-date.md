# Date round-trip

Status: ready-for-agent
Part of: [Guarantee 1: Round-trip fidelity](../round-trip-fidelity.md)

## What to build

Add `fieldValue.date` to `@tablecore/schema` and its storage in the engine, following the path built in ticket 06. `YYYY-MM-DD` of a real day with years 0001–9999 reads back exactly, stored as `TEXT`; impossible days (`2026-02-29`), `0000-01-01`, full ISO date-times and other formats are rejected.

## Blocked by

- [06: Tracer bullet: text round-trip](06-tracer-bullet-text.md)

## Acceptance criteria

- [ ] The spec's round-trip property test passes for `date` with the spec's edge-case generators for this type.
- [ ] Rejected writes leave the Record unchanged; `checkInvariants()` is empty after every Operation.
- [ ] `bun run verify` passes.
