# Guarantee 7: Identifier safety

Status: ready-for-agent

## Problem Statement

SQL cannot bind an identifier as a parameter, so every Table and Column name is spliced into the statement text. A Host application passes End users' text to the engine as Names, Labels and Values. Today every identifier goes through one quoting function and every Value is a bound parameter, but statements are plain template strings: nothing stops a future change from splicing a Label or a Value into SQL, and nothing proves that hostile input leaves a statement's structure alone.

## Solution

> Every SQL statement the engine runs is built by one tag from constant text, quoted identifiers (a validated Name or an Engine name) and `?` placeholders; Values are always bound parameters. Input that a client sends, accepted or rejected, never changes the structure of a statement.

The compiler enforces the first half: the SQLite adapter accepts only statements built by the tag. A property test with hostile input proves the second half through the public interface ([Operations](operations.md)).

## User Stories

1. As a Host application developer, I want to pass any text an End user types as a Label or a Value without escaping it, so that I never think about SQL.
2. As a Host application developer, I want a Name that is not a valid Name rejected before any SQL runs, so that a hostile Name changes nothing.
3. As a Host application developer, I want a Name that is also an SQL keyword, such as `select` or `order`, to work like any other Name, so that End users are not surprised by reserved words.
4. As an engine maintainer, I want the compiler to reject SQL built from a plain string, so that a careless change cannot open an injection.
5. As an engine maintainer, I want a property test that sends SQL metacharacters through every input, so that a regression fails the build.

## Implementation Decisions

- **Tag**: `` sql`…` `` returns a branded `Sql`. Its interpolations accept only `Sql`, that is another `` sql`…` `` or the result of `quote()`, plus a helper that joins a list of `Sql`. A Value can never be interpolated; it goes into the parameter array behind a `?`.
- **Quote**: `quote()` takes a `Name` or an Engine name (`id`, `version` or a name starting with `_`) and returns `Sql`. It still doubles `"` as defence in depth, though a valid Name cannot contain one.
- **Adapter**: `run` and `all` take `Sql` only. All SQL of the engine goes through them: Metadata, Journal, Records, undo, prune and invariants. Constant fragments such as `deleted_seq IS NULL` become `` sql`…` `` fragments too.
- **Names**: unchanged. A Name is validated by Zod before any SQL (ADR 0009). Engine names never equal a Name: a Name starts with a letter and is never `id`, `version` or `sqlite_*`.

## Testing Decisions

- **Hostile input**: a property test generates strings full of SQL metacharacters and keywords (`"`, `'`, `;`, `--`, `/*`, `*/`, `)`, `\0`, `?`, `$1`, `:x`, `@x`, `DROP TABLE`, `select`, `order`) and sends them as Labels, as text Values and as candidate Names, through `createTable`, `addField`, `renameTable`, `renameField`, `createRecord` and `updateRecord`.
  - An accepted Label or Value reads back exactly.
  - A rejected Name leaves `schema()` and every Record unchanged.
  - `checkInvariants()` stays empty, so no SQL table or Column appeared or disappeared.
- **Types**: `types.test.ts` proves with `@ts-expect-error` that the adapter rejects a plain string and that the tag rejects a plain string or number as an interpolation. These tests reach an internal module: the third exception to "public interface only", next to Guarantee 2's detection tests and Guarantee 3's fault tests.

## Out of Scope

- A tampered Document file: whoever can write the file controls the Document anyway. A Name in Metadata that is not a valid Name already fails to parse.
- Query building for filters, sorts and formulas: when those Operations exist, they use the same tag.
