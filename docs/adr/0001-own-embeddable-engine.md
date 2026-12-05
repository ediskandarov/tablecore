# Build our own embeddable table engine

None of the reviewed open-source Airtable alternatives could be embedded as a library: licensing or architecture ruled each one out. tablecore is a small engine of our own that borrows ideas instead: from Grist, one SQLite file per Document with Metadata inside it and every change made by a logged Operation; from Baserow and Teable, a real SQL table per Table and a real Column per Field.

## Considered Options

- Baserow, NocoDB, Teable, NocoBase, APITable, Grist: rejected for licensing or architecture.
