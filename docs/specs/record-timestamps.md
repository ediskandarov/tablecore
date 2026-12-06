# Guarantee 9: Record timestamps

Status: ready-for-agent

## Problem Statement

End users of a business tool want to know when a Record was created and when it last changed: to sort new leads first, to find stale tasks, to answer "who touched this last week". Today a Host application has to keep its own clock next to the engine. Its times drift from what the Document holds: an undo, a batch or a Link write changes a Record without the host noticing. And a server clock that jumps backwards can make a Record look changed before it was created.

## Solution

> Every Record has `created_at`, the time of the Journal entry that created it, and `updated_at`, the time of the entry that gave it its current Version. Times come from the Document's clock, never decrease along `seq`, and an Undo gives a Record back its earlier times with its earlier Version.

Both are read-only engine Columns on every Record, next to `id` and `version`. The time of a change is taken once per Operation from a clock the Host application may supply, so tests and hosts control it.

## User Stories

1. As an End user, I want to see when a Record was created, so that I can sort and filter by age.
2. As an End user, I want to see when a Record last changed, so that I can find stale or recently edited Records.
3. As an End user, I want a Record's times to stay as they were when I undo my change, so that an undo leaves no trace in "last changed".
4. As an End user, I want renaming or deleting a Field to leave the times of Records alone, so that a schema change does not look like everyone edited everything.
5. As an End user, I want changing a Link to update the time of the Record that holds it, so that "last changed" covers every Value.
6. As an End user, I want a Record never to look changed before it was created, so that times are believable.
7. As a Host application developer, I want `created_at` and `updated_at` in every `read()` and in `recordSchema()`, so that I need no extra call.
8. As a Host application developer, I want times as ISO 8601 UTC strings with milliseconds, so that they survive JSON and sort as text.
9. As a Host application developer, I want to supply the clock when I open a Document, so that the engine uses my server's time and my tests are deterministic.
10. As a Host application developer, I want the system clock used when I supply none, so that the default just works.
11. As a Host application developer, I want an invalid clock reading to fail the Operation without changing anything, so that a broken clock never writes garbage.
12. As a Host application developer, I want times never to decrease even if my clock jumps backwards, so that ordering by time agrees with the order of changes.
13. As a Host application developer, I want every Record written by one batch to get the same time, so that a batch reads as one change.
14. As a Host application developer, I want `updated_at` to change exactly when the Version changes, so that the two never disagree.
15. As a Host application developer, I want `created_at` and `updated_at` rejected in writes, so that nobody forges them.
16. As a Host application developer, I want the compiler to type both as a `Timestamp` in reads and to reject them in writes.
17. As a Host application developer, I want `created_at` and `updated_at` reserved as Names, so that no Field collides with them.
18. As a Host application operator, I want times to survive pruning and reopening the Document, so that pruning never loses or rewinds them.
19. As an engine maintainer, I want invariants tying Record times to the Journal, so that a wrong time fails the build.
20. As an engine maintainer, I want a model-based test with a clock that jumps forwards, backwards and stands still, so that every ordering is checked.

## Implementation Decisions

### Timestamp

- A `Timestamp` is a branded Zod schema in `@tablecore/schema`: an ISO 8601 UTC string with milliseconds, `YYYY-MM-DDTHH:mm:ss.sssZ`, years 0001–9999.

### Clock

- `openDocument(path, options?)` takes `options.clock: () => number`, milliseconds since the epoch, defaulting to the system clock.
- The engine reads the clock once per Operation, batch or Undo. A reading that is not a finite integer within years 0001–9999 fails the Operation with an error distinct from validation and Conflict errors, and the Document is unchanged.
- The time of an Operation is the larger of the reading and the last time issued in the Document, so times never decrease. Two Operations may get the same time.

### Records

- Every Record's Row gets engine Columns `created_at` and `updated_at`, next to `id` and `version`. Both appear in `read()` and in `recordSchema()`; writes omit them like `id` and `version`, and a write naming them is rejected.
- `created_at` and `updated_at` become reserved Names (ADR 0009).
- `createRecord` sets both to the Operation's time. `updated_at` changes exactly when the Version changes, to the time of that entry: an effective write of Values, including a Link write. Renames, deleting a Field and other schema Operations change neither.
- Every Record a batch writes gets the batch's time, as it gets the batch's `seq` as its Version.
- An Undo gives a Record back its earlier `created_at` and `updated_at` together with its earlier Version, and an Undo that brings back a removed Record restores both.

### Journal and Document

- Every Journal entry stores its time `at`. The Document stores the last time issued. Both survive `prune`; neither is ever lowered.

### Invariants

- `checkInvariants()` gains a time invariant:
  - `at` never decreases along `seq`, and the Document's last time is not below the last entry's `at`;
  - for every Record, `created_at` ≤ `updated_at` ≤ the Document's last time;
  - while the entry whose `seq` is a Record's Version is in the Journal, the Record's `updated_at` equals that entry's `at`.

### Interface

- `operations.md` gains the clock option, `created_at` and `updated_at` in Records, and `Timestamp`.

## Testing Decisions

- Test through the public interface ([Operations](operations.md)): `openDocument(path, { clock })` with a deterministic test clock, `doc.apply`, `table.apply`, `read`, `recordSchema()`, `checkInvariants()`. A good test asserts what a Host application can observe, never the Columns directly.
- **Clock sequences**: a property test drives Operations with arbitrary clock readings, including jumps backwards and repeated values, and checks that times never decrease, `updated_at` moves exactly with the Version, and every Record of a batch gets one time.
- **Undo**: undo restores both times with the Version; undo of an undo reapplies the later times.
- **Invalid readings**: `NaN`, fractions, values outside years 0001–9999 fail the Operation and change nothing.
- **Persistence**: times and the last issued time survive `prune` and reopening the file; a clock behind the last time issued after reopening still yields non-decreasing times.
- **Model-based test**: the existing `fc.commands` model gains a clock command and predicts `created_at` and `updated_at` of every Record.
- **Detection test**: `corruptDocument` breaks a Record's `updated_at` or an entry's `at`, and `checkInvariants()` reports it; this is the existing exception to "public interface only" (Guarantee 2).
- **Types**: `types.test.ts` proves `Timestamp` in reads and rejects `created_at` and `updated_at` in writes.
- **Default clock**: a smoke test checks that without a clock the times are valid `Timestamp`s.

## Out of Scope

- Times on Tables, Fields or the schema.
- Writing `created_at` or `updated_at` from the client, for example when importing: a later Guarantee.
- Filtering and sorting by time: with queries.
- Who made a change: the engine knows no users (ADR 0008).
- Time zones: times are UTC; showing local time is the Host application's concern.
