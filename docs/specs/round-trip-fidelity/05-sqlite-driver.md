# SQLite driver

Status: done
Part of: [Guarantee 1: Round-trip fidelity](../round-trip-fidelity.md)

## Question

The plan was better-sqlite3 behind a thin adapter, with libSQL/Turso possible later since the file format is the same. The repo runs and tests on Bun, where better-sqlite3 does not load. Do we use `bun:sqlite` behind the adapter, or run the engine's tests under Node?

## Answer

`bun:sqlite` behind a thin adapter; tests run under Bun. Other drivers (better-sqlite3, libSQL) can be added behind the same adapter later.

Superseded by [ADR 0014](../../adr/0014-engine-runs-on-turso.md): the engine runs on Turso.

Facts checked with `bun:sqlite` 1.4.6 on an untyped Column: `NaN` is stored as `NULL`, a lone surrogate becomes U+FFFD, an integer beyond 2^53 is stored exactly but read back rounded unless `safeIntegers` is on, `-0` and `Infinity` survive SQLite but not JSON, a JS integer binds as `INTEGER` and `true` as `INTEGER` 1.
