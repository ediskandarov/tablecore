# A Record that a Link points at is not deleted

`deleteRecord` is refused with a Conflict while a live Link of another Record points at the Record, instead of removing that Link from the Records that hold it, as Airtable and its kin do. Every Operation then changes only the Records it names, so each changed Record has its own Version stated by its caller, the Journal entry reverses exactly what was asked, and the refusal is the one Guarantee 8 already makes for an undo of `createRecord`. The Host application finds the Records that hold a Link with a Query by `includes`, and clears those Links before deleting.

## Considered Options

- Removing the Link from every Record that holds it: one Operation would change the Values, Versions and Timestamps of Records the caller never named and never read, so a concurrent edit of those Records would be lost or refused for a reason its author cannot see. It can come later as its own Guarantee without breaking a Host application that handles the refusal.
- Letting each call choose between the two: two meanings to test, undo and document for one Operation.
