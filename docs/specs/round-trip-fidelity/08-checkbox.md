# Checkbox round-trip

Status: done
Part of: [Guarantee 1: Round-trip fidelity](../round-trip-fidelity.md)

## What to build

Add `fieldValue.checkbox` to `@tablecore/schema` and its storage in the engine, following the path built in ticket 06. `true` and `false` read back as booleans, stored as `INTEGER` 0/1; a new checkbox Field has no Value (three states); non-booleans, including `0` and `1`, are rejected.

## Blocked by

- [06: Tracer bullet: text round-trip](06-tracer-bullet-text.md)

## Acceptance criteria

- [x] The spec's round-trip property test passes for `checkbox` with the spec's edge-case generators for this type.
- [x] Rejected writes leave the Record unchanged; `checkInvariants()` is empty after every Operation.
- [x] `bun run verify` passes.
