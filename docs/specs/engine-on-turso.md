# Guarantee 12: Engine on Turso

Status: ready-for-agent

## Problem Statement

tablecore will run on top of Turso, first as a local file and later on Turso Cloud, but today the engine opens a Document with `bun:sqlite` and every call is synchronous. Code proven only on SQLite can lean on what Turso lacks, such as functions registered by the application or FTS5, and nobody notices until a Host application switches. Turso's driver answers only with `Promise`s, so a synchronous engine cannot run on it at all. And once calls are asynchronous, two Operations on one Document can interleave inside a transaction, which the engine has never had to prevent. Meanwhile a Document must stay a file that `sqlite3` and other tools open, because readable Names were chosen for exactly that (ADR 0009).

## Solution

> Every earlier Guarantee holds with the Document opened by Turso. Every engine call that touches a Document returns a `Promise`, the Operations of one Document run one at a time in the order they were called, and a Document the engine wrote stays a valid SQLite file.

The engine replaces `bun:sqlite` with Turso's driver (ADR 0014) and becomes asynchronous. The whole existing test suite runs on Turso, unchanged except for `await`. `bun:sqlite` stays only in one test, as the reference that a Document is still a SQLite file.

## User Stories

1. As a Host application developer, I want the engine to run on Turso, so that I can build on the database tablecore targets.
2. As a Host application developer, I want every Guarantee I rely on to hold on Turso, so that switching the database changes nothing I can observe.
3. As a Host application developer, I want `openDocument` to accept a file path or `":memory:"` as before, so that opening a Document stays the same.
4. As a Host application developer, I want every call that reads or changes a Document to return a `Promise`, so that the engine fits an asynchronous server and a future network database.
5. As a Host application developer, I want `doc.table(tableId)` to reject an unknown Table when I await it, so that a wrong id fails where I name it, as before.
6. As a Host application developer, I want Operations I start at the same time on one Document to run one after another, in the order I called them, so that concurrent requests never interleave inside a transaction.
7. As a Host application developer, I want each Operation's `Promise` to settle with that Operation's own result or error, so that one failing request does not fail its neighbours.
8. As a Host application developer, I want an Operation that fails to leave the Document unchanged and the queue running, so that the next request proceeds normally.
9. As a Host application developer, I want `read`, `schema`, `recordSchema` and `checkInvariants` to wait for Operations called before them, so that I read what I just wrote.
10. As a Host application developer, I want `prune` to take its turn in the same order, so that it never runs in the middle of an Operation.
11. As a Host application developer, I want `close` to finish the calls already made and refuse later ones, so that closing never cuts a transaction in half.
12. As a Host application developer, I want each Operation's time taken when it runs, not when I called it, so that Timestamps still never decrease along `seq`.
13. As a Host application developer, I want the compiler to type every call's result as a `Promise` of the same result as before, so that the types still carry my Fields from `createTable` to `read`.
14. As a Host application developer, I want the errors I get (`ZodError`, `ConflictError`, `UnknownIdError`, `ClockError`) unchanged, so that my error handling keeps working.
15. As a Host application operator, I want a Document written by the engine to open in `sqlite3` and other SQLite tools, so that I can inspect and back it up with ordinary tools.
16. As a Host application operator, I want a Document to pass SQLite's own integrity check, so that I can trust the file outside the engine.
17. As an End user, I want my Tables, Fields and Records to read back exactly as before, so that the change of database is invisible to me.
18. As an engine maintainer, I want the engine to depend only on Turso's driver at a pinned version, so that a driver update is a deliberate change.
19. As an engine maintainer, I want the whole suite, the model-based test included, to run on Turso, so that the engine never relies on SQL that Turso lacks.
20. As an engine maintainer, I want `checkInvariants()` to ignore the tables Turso keeps for itself, so that an invariant reports only the engine's own problems.
21. As an engine maintainer, I want the fault and corruption tests to touch the file through Turso, so that two database engines never hold one file open.
22. As an engine maintainer, I want a test that runs concurrent calls and compares them with the same calls run one by one, so that the order of the queue is proven.

## Implementation Decisions

### Driver

- The engine opens a Document with `@tursodatabase/database` at an exact pinned version, local file or `":memory:"`, and no longer imports `bun:sqlite`.
- The thin driver layer keeps its shape (`run`, `all`, `transaction`, `close`, statements only as `Sql`) but becomes asynchronous. It stays the one place that talks to the driver, so Turso Cloud can later come in behind it.
- Each Operation is still one `BEGIN IMMEDIATE` transaction (Guarantee 3), rolled back on any error.
- Turso modes that change the file format, such as MVCC, stay off (ADR 0014).
- `close` checkpoints the `-wal` file into the Document file, so the file alone holds every committed change.
- The engine uses only SQL that Turso supports. Every statement the engine runs today was checked on Turso 0.8.4: `AUTOINCREMENT`, `REFERENCES`, composite keys, `typeof`, `json_each`, `sqlite_schema`, `pragma_table_xinfo`, every `ALTER TABLE` form in use, `DROP TABLE`, `BEGIN IMMEDIATE`, `ROLLBACK` and `SAVEPOINT`.
- Facts Guarantee 1 relies on, such as how `NaN`, large integers, `-0` and lone surrogates bind and read back, are rechecked on Turso by the existing property tests. Where Turso differs, the engine adapts so that Guarantee 1's Normalization table holds unchanged.

### Asynchronous interface

- `openDocument`, `Document.apply`, `table`, `schema`, `prune`, `checkInvariants`, `close`, and `Table.apply`, `read` and `recordSchema` return a `Promise` of what they returned before.
- `doc.table(tableId)` still checks that the Table exists and rejects with `UnknownIdError` when it does not.
- Validation errors, Conflicts and clock errors are the same error types, delivered as rejections.
- Every `apply` overload keeps its own result type, wrapped in a `Promise`.
- `operations.md` shows the asynchronous signatures.

### One Operation at a time

- Each open Document has one queue. Every call that touches the Document waits for the calls made before it, writes and reads alike, so a read sees every write called before it.
- A call that fails settles its own `Promise` with its error; the calls after it still run.
- The clock is read when an Operation runs, so Timestamps follow `seq` (Guarantee 9).
- `close` waits for the calls already queued, then closes; a call made after `close` rejects with a `ClosedError`.
- Two Documents open on one file, in one process or several, are left to Turso's file locking, as they were to SQLite's.

### Invariants

- `checkInvariants()` ignores tables that Turso keeps for itself (`__turso_internal_*`), as it ignores `sqlite_*`. They cannot collide with a Table, since a Name cannot start with `_`.

## Testing Decisions

- A good test observes what a Host application can observe, through the public interface in [Operations](operations.md), now with `await`. It never asserts which driver is in use or how the queue is built.
- **Existing suite**: every test file moves to `await` and keeps its assertions, the `fc.commands` model test included (fast-check's async commands). Passing on Turso is the proof of "every earlier Guarantee holds".
- **Queue**: a property test starts an arbitrary mix of schema and Record Operations, undos, reads and `prune` on one Document at once with `Promise.all`, some of them invalid. It runs the same calls one by one, awaiting each, on a second Document, and compares every result or error, the Journal through `schema()` and reads, and `checkInvariants()`.
- **Close**: calls queued before `close` finish; a call after `close` rejects.
- **SQLite file**: the engine writes a Document with Tables, Fields of every type, Links, deleted Fields and pruned entries, and closes it. `bun:sqlite` then opens the file read-only, `PRAGMA integrity_check` returns `ok`, and the Records and Metadata it reads match what the engine read. This is the only test that imports `bun:sqlite`.
- **Corruption and faults**: `corruptDocument` and the fault tests write to the file through a raw Turso connection instead of `bun:sqlite`. This stays the one exception to "public interface only" (Guarantee 2).
- **Types**: `types.test.ts` proves that results are `Promise`s of the same types as before, and still rejects wrong Field Names and Values.
- **Speed**: the default and `TABLECORE_DEEP_TESTS` run counts stay the same. If the suite becomes much slower, the cause is measured before any run count is lowered.

## Out of Scope

- Turso Cloud and any network transport: a later Guarantee behind the same driver layer.
- Turso features that change the file format, such as MVCC and concurrent writes.
- Running the suite on both `bun:sqlite` and Turso.
- Queries, text folding and full-text search: Guarantees 13 and later.
- Coordinating several processes that open one Document.

## Further Notes

- The probe that chose this design is recorded in ADR 0014: Turso's driver has `function` but answers `not implemented`, `lower()` folds only ASCII, and FTS5 is missing.
- Turso adds internal tables for `AUTOINCREMENT` to a Document. The SQLite-file test proves that SQLite still reads such a file.
