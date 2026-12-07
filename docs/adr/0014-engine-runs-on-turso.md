# The engine runs on Turso

The engine opens a Document with Turso (`@tursodatabase/database`, an exact pinned version), not with `bun:sqlite`, because tablecore will run on top of Turso, first as a local file and later on Turso Cloud. Turso's driver is asynchronous only, so every engine call returns a `Promise`, and the engine runs the Operations of one Document one after another, since an `await` inside a transaction would otherwise let a second Operation start in the middle of the first. The engine uses only what Turso supports: no functions or collations registered by the application, and no extension modules such as FTS5, which Turso lacks. A Document stays a file that SQLite reads (ADR 0002, ADR 0009): Turso modes that change the file format, such as MVCC, stay off, and a test opens a Document the engine wrote with `bun:sqlite`, read-only, as a reference. This replaces the driver choice of Guarantee 1 ([ticket 05](../specs/round-trip-fidelity/05-sqlite-driver.md)).

## Considered Options

- Staying on `bun:sqlite`: dropped, because the target is Turso, and code tested only on SQLite can rely on what Turso lacks (custom functions, FTS5).
- Both drivers behind one adapter, with the whole suite run on each: dropped, because a second driver doubles the test time and proves nothing Turso alone does not, once the engine targets only Turso.
- Text order and case-insensitive search through `Intl.Collator` or `toLowerCase` registered as SQL functions: impossible on Turso, whose driver answers `not implemented`.

## Consequences

- Text sorts by code point (`BINARY`), and `contains` matches an exact substring, case included. Folding case and diacritics needs a key the engine computes when writing, in a later Guarantee.
- A full-text index cannot use FTS5.
- Turso keeps its own tables in a Document (`__turso_internal_*`, for `AUTOINCREMENT`); they never collide with a Name, which cannot start with `_`.
- Turso keeps every write in the `-wal` file and leaves it there on close, so `close` checkpoints it into the Document file; otherwise a copy of the Document file alone reads as empty.
- Turso is MIT licensed, so ADR 0013 still holds.
