# SQLite driver

Status: ready-for-human
Part of: [Guarantee 1: Round-trip fidelity](../round-trip-fidelity.md)

## Question

The plan was better-sqlite3 behind a thin adapter, with libSQL/Turso possible later since the file format is the same. The repo runs and tests on Bun, where better-sqlite3 does not load. Do we use `bun:sqlite` behind the adapter, or run the engine's tests under Node?
