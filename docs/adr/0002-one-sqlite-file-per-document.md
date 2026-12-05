# One SQLite file per Document, Metadata inside it

Each Document is a single SQLite file that holds both its Metadata and its Records, so schema and data change in one transaction and a Document is self-contained. Links between Tables are joins, which SQL handles natively.

## Considered Options

- MongoDB: rejected, because Links are joins.
- Grist's runtime model, the whole document loaded into memory with a Python formula engine: rejected.
