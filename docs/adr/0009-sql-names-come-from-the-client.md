# SQL names come from the client

A Table or Field is named in SQL by the Name the client supplies: lowercase ASCII matching `^[a-z][a-z0-9_]*$`, at most 64 characters, never `id`, `version`, `created_at`, `updated_at` or `sqlite_*`, unique among live Tables of a Document or live Fields of a Table. The engine validates a Name and never derives or repairs one; the human-readable Label is a separate string stored only in Metadata. We chose this so the SQLite file stays readable to external tools, manual SQL and debugging. A rename is an `ALTER TABLE … RENAME` in the same transaction as the Metadata change, which SQLite makes cheap. References that must survive a rename (formulas, filters, views, schema Operations) use the integer `tableId` and `fieldId`, never the Name.

## Considered Options

- Engine-generated physical names (`t_…`, `f_…`) with user names only in Metadata: we started here and dropped it, because the file was unreadable without the engine.
- Deriving the SQL name from the Label (transliteration, lowercasing): dropped, because the mapping is lossy, collides silently and puts the engine in charge of naming.

## Consequences

Since identifiers cannot be bound as SQL parameters, the only identifiers that reach SQL are validated Names and Engine names, always quoted by one function, and every statement is built by one `sql` tag the compiler enforces; Values are always bound parameters (Guarantee 7).
