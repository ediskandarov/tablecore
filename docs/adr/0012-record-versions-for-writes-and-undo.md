# Record Versions guard writes and undo

The tool is for businesses, where a change must never silently overwrite someone else's: every Record has a Version, the `seq` of the Journal entry that last changed it, and `updateRecord` must state the Version it was based on, or it is refused with a Conflict. Undo addresses one Journal entry by `seq` and is itself an appended Operation, so the Journal only grows, redo is the undo of an undo, and the Host application keeps its own undo and redo stacks of `seq` (the engine knows no users, ADR 0008). Undo of a Record Operation is refused unless the Record still has the Version that entry gave it, and undo gives the Record back its earlier Version, so an Operation and its undo cancel out on their own; undo that removes a Table or Field is refused when any Record in it has a later Version. Schema Operations still conflict by what they touched: the same Table or Field, or a Name the undo would restore.

## Considered Options

- Conflict by touch per Field, with an index of what each Journal entry touched (the first implementation of Guarantee 5): dropped because a Record changed by someone else should not be undone or overwritten without the user knowing, even when another Field changed; it also needed explicit rules for cancelled pairs and for Tables and Fields covering their contents.
- A Version as a counter that grows on every write, undo included: dropped, because then undo, undo of one's own changes would conflict with the first undo.
- Last write wins for concurrent writes: dropped, because changes must be explicit.
- Conflict by value (undo allowed while what the entry wrote is still there): the Journal would have to store new Values as well as old ones.
- An undo stack with a pointer, where a new Operation drops the redo branch: with several clients one client's write would erase another's redo.
