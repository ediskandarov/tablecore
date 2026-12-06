# Record batches with Links

Status: ready-for-agent
Part of: [Guarantee 8: Referential integrity](../referential-integrity.md)

## What to build

Links inside Record batches, as the spec's "Value and Normalization" defines it: a Record batch that writes Links applies like its Operations one by one, and a Link may point only at Records that existed before the batch, even in the Link's own Table.

## Blocked by

- 01: Link Field and Link Values

## Acceptance criteria

- [x] A property test shows a Record batch with Link writes leaves the same state as its Operations one by one, or rejects as the first failing one and changes nothing (prior art: Guarantee 3's batch tests).
- [x] A Link to a Record created earlier in the same batch is rejected with an `UnknownIdError` at `["operations", i, "values", <Field Name>, <index>]`.
- [x] `checkInvariants()` is empty after every case.
- [x] `bun run verify` passes.
