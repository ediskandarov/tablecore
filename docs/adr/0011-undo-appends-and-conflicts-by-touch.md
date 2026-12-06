# Undo appends an Operation and refuses on touch

Undo addresses one Journal entry by `seq` and is itself an Operation appended to the Journal, so the Journal only grows and redo is the undo of an undo; the engine knows no users (ADR 0008), so the Host application keeps track of whose `seq` is whose. An undo is refused with a Conflict when a later entry touched the same Field of the same Record, the same Table or Field, or took a Name it would restore, where an undo that soft deletes a Table or Field also counts anything a later entry touched inside it, ignoring later entries that stand undone together with their undo, since such a pair changes nothing; the Journal records what each entry touched, not the new Values, so only overwritten data is duplicated (ADR 0010).

## Considered Options

- An undo stack with a pointer, where a new Operation drops the redo branch: dropped, because with several clients one client's write would erase another's redo.
- Conflict by value (undo allowed while what the entry wrote is still there): more precise, but the Journal would have to store new Values as well as old ones.
- A version per Record compared on undo: coarser than touch, since a change to another Field of the same Record would block the undo. A Record version for optimistic updates is a separate guarantee, if ever.
