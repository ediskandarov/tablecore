# End user schema changes are Operations, not migrations

Changes an End user makes to Tables and Fields are Operations that generate DDL at runtime, not migration files. A runtime schema builder such as Kysely's fits this; Drizzle, built around migration files, does not. The engine's own system migrations inside a Document are a separate concern and may use an existing migrator or `PRAGMA user_version` with an array of migration functions.
