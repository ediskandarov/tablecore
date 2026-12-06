# Guarantee 6: Ordered changes

Status: needs-triage

> `seq` strictly increases; the Revision grows by exactly 1 with every schema Operation and never decreases; an Operation with a stale `expectedRevision` is rejected and changes nothing; a client can fetch every schema Operation since a Revision that has not been pruned.

See [Operations](operations.md) and ADR 0010.

## To decide in this guarantee: Record versions

Decided direction, from the Guarantee 5 review: the tool is for businesses, where changes must be explicit. Two people editing the same Record must not overwrite each other's work without knowing.

- Every Record gets a version that changes with every write to it.
- `updateRecord` takes an `expectedVersion` and is rejected when the Record changed since it was read (optimistic update), replacing last write wins.
- Undo of a Record Operation then conflicts by Record version, coarser than Guarantee 5's per-Field touch: any later write to the Record blocks it. ADR 0011 is replaced and Guarantee 5's user story 4 changes accordingly.
