# Guarantee 1: Round-trip fidelity

Status: ready-for-agent

## Problem Statement

A Host application writes the Values an End user enters and reads them back through JSON. On the way, Values change silently: JSON turns `-0` into `0` and `Infinity` into `null`, SQLite stores `NaN` as `NULL`, the driver replaces lone surrogates with U+FFFD and rounds integers beyond 2^53, and a date parsed with `new Date()` can shift a day across time zones. Nobody can rely on getting back what was entered, or on knowing what it became.

## Solution

> If the engine accepts value `v` for a Field of type `T`, every read of that Field until the next change returns exactly `normalize_T(v)`. If `v` is rejected, the Document is unchanged. `normalize_T` is idempotent: `normalize_T(normalize_T(v)) = normalize_T(v)`.

The statement covers the whole path JS → JSON → engine → SQLite → JSON → JS, not only SQLite. Every Normalization is written down below; there are no silent conversions.

## User Stories

1. As a Host application developer, I want every accepted Value to read back as its documented Normalization, so that I never write code to compensate for silent changes.
2. As a Host application developer, I want a rejected Value to leave the Document unchanged, so that a failed write needs no cleanup.
3. As a Host application developer, I want each Field type's Normalization written down, so that I can tell End users what happens to their input.
4. As a Host application developer, I want Normalization to be idempotent, so that saving a Value I just read is a no-op.
5. As a Host application developer, I want to run the same validation on the client as the engine does, so that I can show an error before the write is sent.
6. As a Host application developer, I want input of the wrong JS type rejected rather than converted, so that `"10"` never silently becomes `10`.
7. As an End user, I want a number to come back exactly or be rejected, so that it is never rounded without notice.
8. As an End user, I want text to come back with exactly the characters I entered, including spaces and Unicode form.
9. As an End user, I want a date to read back as the same calendar day in every time zone, so that deadlines do not move.
10. As an End user, I want an empty text and a missing Value to stay different, so that clearing a Field and typing nothing are not confused.
11. As an End user, I want a newly added checkbox Field to show no Value rather than unchecked, so that existing Records do not claim an answer nobody gave.
12. As an End user, I want to clear any Field, so that a Value can be removed, not only replaced.
13. As an engine maintainer, I want property tests that deliberately generate edge Values, so that a regression in Normalization fails the build.
14. As an engine maintainer, I want a check that every Column holds a single storage class plus `NULL`, so that sorting and comparison stay consistent.

## Implementation Decisions

- Field types covered: text, number, checkbox, date.
- `normalize_T` is a Zod schema per Field type in `@tablecore/schema`. It takes `unknown` (the result of `JSON.parse`) and either returns the normalized Value or rejects.
- `@tablecore/engine` runs `normalize_T` on every write and is the only place the guarantee depends on. A client may run the same schema early; the engine never relies on that.
- Input types are strict: no conversion between JS types. `null` means no Value for every Field type, and writing `null` clears the Value.
- SQLite is reached through `bun:sqlite` behind a thin adapter that does no validation of its own.
- Every Column holds a single SQLite storage class plus `NULL` (ADR 0005).

| Field type | Accepted                                                          | `normalize_T`                  | Rejected                                                                               | Stored as        |
| ---------- | ----------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------- | ---------------- |
| text       | any `string`, including `''` and whitespace-only                  | identity, no NFC               | strings with lone surrogates; non-strings                                              | `TEXT`           |
| number     | finite `number` with \|v\| ≤ 2^53−1                               | `-0` → `0`, otherwise identity | `NaN`, `±Infinity`, \|v\| > 2^53−1; non-numbers                                        | `REAL`           |
| checkbox   | `true`, `false`                                                   | identity                       | non-booleans                                                                           | `INTEGER` 0 or 1 |
| date       | `string` `YYYY-MM-DD` naming a real calendar day, years 0001–9999 | identity                       | other formats, full ISO date-time strings, impossible days (`2026-02-30`); non-strings | `TEXT`           |
| any        | `null`                                                            | identity                       |                                                                                        | `NULL`           |

Decisions and the facts behind them: [01 empty vs absent](round-trip-fidelity/01-empty-vs-absent.md), [02 number range](round-trip-fidelity/02-number-range.md), [03 text and Unicode](round-trip-fidelity/03-text-unicode.md), [04 date format](round-trip-fidelity/04-date-format.md), [05 SQLite driver](round-trip-fidelity/05-sqlite-driver.md).

## Testing Decisions

- Test only external behavior: write through the engine's public API, serialize through JSON, read back, compare.
- Property tests with fast-check, one per Field type:

  ```
  for any generated v:
    either write(f, v) is rejected and the Row is unchanged,
    or     read(f) == normalize_T(v)
    and    normalize_T(read(f)) == read(f)
    and    typeof(column) in SQLite is the storage class of T, or null
  ```

- Generators deliberately produce edge Values: `-0`, ±(2^53−1), ±2^53, `NaN`, `±Infinity`, lone surrogates, NFD text, `''`, whitespace-only strings, `2026-02-29`, `2024-02-29`, `0000-01-01`, `9999-12-31`, full ISO date-time strings, values of the wrong JS type, `null`.
- Prior art: none yet.

## Out of Scope

Atomicity of batches (Guarantee 3), concurrent writes, schema changes, durability after a crash (provided by SQLite), datetime (format decided in ticket 04).
