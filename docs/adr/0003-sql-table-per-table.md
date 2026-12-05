# A real SQL table per Table, DDL generated from Metadata

Every Table is a real SQL table and every Field a real Column. The Metadata tables (`_tables`, `_fields`) are the source of truth: DDL is generated from them and runs in the same SQLite transaction as the Metadata change, so schema and data cannot drift.
