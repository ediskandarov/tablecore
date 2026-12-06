# Guarantee 3: Operation atomicity

Status: done

## Problem Statement

A Host application often needs several changes to land together: a Table renamed and a Field added, or a hundred Records imported. If the engine fails half-way, through an invalid Value in the 50th Record, a constraint SQLite rejects, or a write lock lost to another process, the Document is left half-changed and the host must work out what to clean up.

## Solution

> An Operation, including a batch, applies fully or not at all.

Every Operation runs in one SQLite transaction. A batch is an Operation too: plain data, `{ type: "batch", operations: [...] }`, validated by Zod and applied in one transaction. There are two kinds: a schema batch through `doc.apply` and a Record batch through `table.apply`.

## User Stories

1. As a Host application developer, I want an Operation that fails to leave the Document unchanged, so that a failed write needs no cleanup.
2. As a Host application developer, I want to send several schema Operations as one batch, so that End users never see a half-applied schema change.
3. As a Host application developer, I want to write many Records of one Table as one batch, so that an import either lands whole or not at all.
4. As a Host application developer, I want each Operation in a batch to see the changes made by the ones before it, so that a batch reads like a script.
5. As a Host application developer, I want an error in a batch to name the failing Operation's position, so that I can show the End user which change failed.
6. As a Host application developer, I want a batch's results typed per Operation, so that I get the created ids without casting.
7. As an End user, I want to undo a batch as one step, so that one action is one undo.
8. As an engine maintainer, I want tests that force a failure in the middle of an Operation, so that rollback is proven, not assumed.

## Implementation Decisions

### Transactions

- Every Operation, single or batch, runs in one transaction opened with `BEGIN IMMEDIATE`, so the write lock is taken before any check and a busy file fails before anything is written.

### Batches

- **Shape**: `{ type: "batch", operations: [...] }`, with at least one Operation; a batch inside a batch is rejected.
- **Schema batch** through `doc.apply`: schema Operations only.
- **Record batch** through `table.apply`: Record Operations of that Table only. They carry no `tableId`, and their Values are typed by the Table's Fields.
- **No references**: an Operation in a batch addresses only ids that exist before the batch. Creating a Table and writing Records into it atomically is out of scope.
- **In order**: Operations apply one after another inside the transaction, each validated against the state the previous ones left. Any failure rolls back the whole batch.
- **Errors**: the path of a `ZodError` starts with `["operations", i]`, and `UnknownIdError` gains the same `path`.
- **Result**: an array of results in Operation order, typed as a tuple of each Operation's result.
- **Journal**: a batch is one Operation for the Journal and for undo. How a batch moves the Revision is decided in Guarantee 6.

## Testing Decisions

- **Rejected batch**: a property test generates a batch of valid Operations with one invalid Operation at a random position. After the rejection, `schema()` and every known Record are unchanged and `checkInvariants()` is empty.
- **Accepted batch**: a property test checks that a valid batch leaves the same state as applying its Operations one by one.
- **Fault tests** are the second exception to "public interface only", next to Guarantee 2's detection tests.
  - Before the Operation, they open the Document's temporary file with `bun:sqlite` and prepare a conflict. For example, an SQL table already holds the Name a `createTable` will use, so the Metadata insert succeeds and `CREATE TABLE` fails.
  - They then assert that `schema()` and the file are unchanged.
- **Types**: `types.test.ts` proves the batch overloads and their tuple results.

## Out of Scope

- Mixed batches of schema and Record Operations, and references to ids created earlier in the same batch: a later stage, when an import needs them.
- Atomic writes across several Tables: a later Guarantee, after Links (Guarantee 8).
- Process crashes mid-transaction, SQLite journal settings and durability: SQLite's own atomic commit is relied on.
- Concurrent writers (last write wins).
