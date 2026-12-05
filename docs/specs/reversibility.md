# Guarantee 5: Reversibility

Status: needs-triage

> Every Operation in the Journal can be reversed, and reversing it restores the Document's previous state; pruning ends reversal before the pruning point.

See [Operations](operations.md) and ADR 0010.

## Open question: undo with interleaved writes

Two clients write to the same Record:

| seq | client | Operation                      |
| --- | ------ | ------------------------------ |
| 10  | A      | Record 1: `price` 1 → 2        |
| 11  | B      | Record 1: `title` Milk → Bread |
| 12  | B      | Record 1: `price` 2 → 3        |

A asks to undo. Undoing the latest Operation reverses B's change; reversing seq 10 as is silently overwrites B's `price` 3 with 1. Proposed, to confirm when this guarantee starts:

- Undo addresses one Journal entry by `seq`; the engine knows no users (ADR 0008), so the Host application tracks which `seq` belong to whom.
- Undo appends a new Operation with its own inverse instead of removing the entry: the Journal only grows, and redo is the undo of an undo. Undoing a schema Operation increases the Revision.
- Undo of `seq` is rejected with a conflict error when a later Operation touched the same Field of the same Record, or the same Table or Field, or took a Name it would restore. Other Fields of the same Record do not conflict.
