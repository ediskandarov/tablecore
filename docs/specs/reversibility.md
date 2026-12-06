# Guarantee 5: Reversibility

Status: ready-for-agent

## Problem Statement

End users make mistakes: they overwrite a price, delete the wrong Field, rename a Table by accident. A Host application needs to offer undo for any change, schema or Records, even when several clients write to the same Document. A naive undo silently overwrites another client's later change, and an undo log that grows forever eventually costs more than the data.

## Solution

> Every Operation in the Journal can be reversed, and reversing it restores the Document's previous state; pruning ends reversal before the pruning point.

Undo is an Operation, `{ type: "undo", seq }`, appended to the Journal like any other (ADR 0011). It restores what the addressed entry changed, and is refused with a Conflict when a later entry touched the same thing. `prune({ keepLast })` drops older entries and removes for good what they soft-deleted.

## User Stories

1. As an End user, I want to undo any change I made to Records or to the schema, so that a mistake is not final.
2. As an End user, I want to redo what I undid, so that undoing is not final either.
3. As an End user, I want my undo refused rather than allowed to overwrite someone else's later change, so that collaboration never loses work silently.
4. As an End user, I want undo to work while others change other Fields of the same Record, so that unrelated edits do not block me.
5. As a Host application developer, I want every `apply` to return its `seq`, so that I can remember which changes are whose and offer undo for them.
6. As a Host application developer, I want a Conflict reported with the entry that caused it, so that I can explain to the End user why undo failed.
7. As a Host application operator, I want to prune the Journal to its latest entries, so that it does not grow forever and deleted data is finally removed.
8. As an engine maintainer, I want a model test that predicts every undo and Conflict independently of the engine, so that a wrong restore or a missed Conflict fails the build.

## Implementation Decisions

### Undo

- **Shape**: `{ type: "undo", seq }` through `doc.apply`, for any Journal entry, schema or Record, single or batch. Every `apply` returns `seq`.
- **Append only**: an undo is a new Journal entry with its own inverse. Redo is the undo of an undo. There is no undo stack or pointer.
- **Batches**: a batch is one entry, undone whole. An undo inside a batch is not allowed yet.
- **Record Operations**:
  - Undo of `updateRecord` restores the old Values of the changed Fields.
  - Undo of `createRecord` deletes the row; its inverse holds the row's Values, so redo inserts it again with the same `recordId`, which AUTOINCREMENT never reuses.
- **Schema Operations**:

  | Operation                    | Undo                                                              |
  | ---------------------------- | ----------------------------------------------------------------- |
  | `createTable`                | soft delete the Table                                             |
  | `addField`                   | soft delete the Field                                             |
  | `deleteTable`, `deleteField` | restore `_table_<id>` or `_field_<id>` to its Name, Values intact |
  | `renameTable`, `renameField` | restore the previous Name and Label                               |

### Conflict

- An undo of `seq` is refused with a `ConflictError` when a later entry still in the Journal:
  - changed the same Field of the same Record;
  - changed, deleted or renamed the same Table or Field;
  - took a Name the undo would restore.
- Other Fields of the same Record do not conflict.
- **A Table or Field covers what is inside it**: an undo that soft deletes a Table or Field, such as the undo of `createTable` or `addField`, conflicts when a later entry created or changed a Record, added a Field or wrote a Value in that Table, or wrote a Value in that Field.
- **Cancelled pairs do not count**: when checking an undo of `seq` N, a later entry M is ignored while it stands undone, and so is the undo that undid it, provided M is also later than N; together they change nothing. Undoing that undo (a redo) puts M back in effect, so it conflicts again.
  - Set `price` at seq 1 and at seq 2, undo seq 2 as seq 3: undo of seq 1 is allowed, because seq 2 and seq 3 cancel.
  - Redo seq 3 as seq 4: undo of seq 1 conflicts with seq 2 again.
- The Journal records what each entry touched, not the new Values (ADR 0011).
- `ConflictError` carries the `seq` of the conflicting entry and, in `touched`, only those of its touches that overlap what the undo needs. It is distinct from `ZodError` and `UnknownIdError`.
- An undo of a `seq` that does not exist or was pruned is an `UnknownIdError` with `kind: "seq"`.

### Prune

- `doc.prune({ keepLast: n })` with `n ≥ 0` keeps the latest `n` Journal entries and drops the rest. A batch counts as one entry. `prune` is not an Operation and is not journaled.
- Tables and Fields soft-deleted by a dropped entry, including the soft deletes done by undoing `createTable` or `addField`, are removed with `DROP TABLE` or `ALTER TABLE … DROP COLUMN`.
- Metadata records the `seq` that soft-deleted each object, replacing Guarantee 2's `deleted` mark. `physicalSchema` no longer expects objects removed by `prune`.
- A new invariant, `softDelete`, reports a soft-deleted Table or Field whose deleting `seq` is no longer in the Journal: `prune` should have removed it.

## Testing Decisions

- Guarantee 2's and Guarantee 4's `fc.commands` model gains `undo` and `prune` commands. The model predicts every result and every Conflict from its own state, never by asking the engine.
- **Undo of the latest entry** brings the whole Document, `schema()` and every known Record, back to exactly its state before that entry.
- **Undo of an earlier entry** without Conflict restores only what that entry changed and leaves everything else as it is.
- **After `prune`**, undo of a dropped entry is an `UnknownIdError`, and Tables and Fields it soft-deleted are gone from the file.
- After every command `checkInvariants()` is empty.
- `types.test.ts` proves the `undo` overload and the `seq` in every result.

## Out of Scope

- A version per Record and `expectedVersion` for optimistic updates: Guarantee 6, which also moves the Conflict check for Record Operations to Record versions. Until then concurrent writes to one Record are last write wins.
- How undo moves the Revision: Guarantee 6.
- Undo inside a batch, and atomic undo of several entries.
