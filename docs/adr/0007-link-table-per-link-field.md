# Each Link Field has its own link table

Link Values are stored in a separate table per Link Field instead of in a Column, which gives many-to-many and reverse Links without duplicating data. An End user may decide at any moment that a Link should hold several Records, so every Link is a list from the start and limiting it to one Record is a constraint, never a change of storage.

## Considered Options

- A foreign-key Column per Link Field: the existing machinery for Columns (Normalization, Versions, undo, soft delete) would apply almost for free, but it holds one Record only, and allowing several would need a migration from a Column to a table.
- A JSON array of ids in a Column: many-to-many without integrity, indexes or cheap reverse lookups.
- A foreign-key Column for single Links and a link table for multiple ones: two storages and two code paths, and switching between them is still a migration.
