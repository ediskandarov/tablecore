# Guarantee 1: Round-trip fidelity

Status: needs-info
Blocked by: 01, 02, 03, 04, 05 (in `round-trip-fidelity/`)

## Problem Statement

A Host application writes the Values an End user enters and reads them back through JSON. On the way, Values change silently: JSON turns `-0` into `0` and `NaN` into `null`, a JS `number` loses integers beyond ±2^53, a date parsed with `new Date()` can shift a day across time zones, and SQLite type affinity converts text to numbers. Nobody can rely on getting back what was entered, or on knowing what it became.

## Solution

> If the engine accepts value `v` for a Field of type `T`, every read of that Field until the next change returns exactly `normalize_T(v)`. If `v` is rejected, the Document is unchanged. `normalize_T` is idempotent: `normalize_T(normalize_T(v)) = normalize_T(v)`.

The statement covers the whole path JS → JSON → engine → SQLite → JSON → JS, not only SQLite. Every Normalization is written down per Field type; there are no silent conversions.

## User Stories

1. As a Host application developer, I want every accepted Value to read back as its documented Normalization, so that I never write code to compensate for silent changes.
2. As a Host application developer, I want a rejected Value to leave the Document unchanged, so that a failed write needs no cleanup.
3. As a Host application developer, I want each Field type's Normalization written down, so that I can tell End users what happens to their input.
4. As a Host application developer, I want Normalization to be idempotent, so that saving a Value I just read is a no-op.
5. As a Host application developer, I want the same Normalization on the client and in the engine, so that the client can show the stored Value before the write returns.
6. As an End user, I want a number to come back exactly or be rejected, so that it is never rounded without notice.
7. As an End user, I want text to come back with the same characters, so that search and comparison behave as I expect.
8. As an End user, I want a date to read back as the same calendar day in every time zone, so that deadlines do not move.
9. As an End user, I want empty and absent Values to follow one documented rule, so that a cleared Field and a never-filled Field behave predictably.
10. As an End user, I want an unchecked checkbox and an empty checkbox to follow one documented rule, so that filters on it are predictable.
11. As an engine maintainer, I want property tests that deliberately generate edge Values, so that a regression in Normalization fails the build.
12. As an engine maintainer, I want a check that every Column holds a single storage class plus `NULL`, so that sorting and comparison stay consistent.

## Implementation Decisions

- Field types covered: text, number, checkbox, date.
- `normalize_T` lives in `@tablecore/schema`, shared by client and engine.
- Every Column holds a single SQLite storage class plus `NULL` (ADR 0005).
- Proposed storage, confirmed by tickets 01–04:

  | Field type | Stored as               |
  | ---------- | ----------------------- |
  | text       | `TEXT`                  |
  | number     | `INTEGER` or `REAL`     |
  | checkbox   | `INTEGER` 0/1           |
  | date       | `TEXT` ISO `YYYY-MM-DD` |

- Open decisions: empty vs absent (01), number range and special values (02), text and Unicode (03), date format (04), SQLite driver (05).

## Testing Decisions

- Test only external behavior: write through the engine's public API, serialize through JSON, read back, compare.
- Property tests with fast-check, one per Field type:

  ```
  for any generated v:
    either write(f, v) is rejected and the Row is unchanged,
    or     read(f) == normalize_T(v)
    and    normalize_T(read(f)) == read(f)
    and    typeof(column) in SQLite == the storage class of T
  ```

- Generators deliberately produce edge Values: `-0`, 2^53+1, `NaN`, `Infinity`, lone surrogates, non-NFC text, whitespace-only strings, dates on a day boundary.
- Prior art: none yet.

## Out of Scope

Atomicity of batches (Guarantee 3), concurrent writes, schema changes, durability after a crash (provided by SQLite).
