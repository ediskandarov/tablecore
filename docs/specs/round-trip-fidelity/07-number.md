# Number round-trip

Status: ready-for-agent
Part of: [Guarantee 1: Round-trip fidelity](../round-trip-fidelity.md)

## What to build

Add `fieldValue.number` to `@tablecore/schema` and its storage in the engine, following the path built in ticket 06. `-0` becomes `0`; finite values with |v| ≤ 2^53−1 read back exactly; `NaN`, `±Infinity`, |v| > 2^53−1 and non-numbers are rejected. Stored as `REAL` even for integers, so `checkInvariants()` sees one storage class.

## Blocked by

- [06: Tracer bullet: text round-trip](06-tracer-bullet-text.md)

## Acceptance criteria

- [ ] The spec's round-trip property test passes for `number` with the spec's edge-case generators for this type.
- [ ] Rejected writes leave the Record unchanged; `checkInvariants()` is empty after every Operation.
- [ ] `bun run verify` passes.
