# tablecore

A TypeScript library that keeps user-defined tables, their typed fields and their records inside one SQLite file, and states its behavior as tested guarantees.

## Language

### Storage

**Document**:
One SQLite file managed by the engine, holding its **Metadata** and the **Records** of every **Table**.
_Avoid_: file, base, workspace, database

**Metadata**:
The engine's own tables inside a **Document** that describe every **Table** and **Field**; the source of truth for the Document's structure.
_Avoid_: system tables, catalog

**Column**:
The SQL column that stores the **Values** of one **Field**, named by the Field's **Name**.

**Row**:
The SQL row that stores one **Record**.

### Schema

**Table**:
A collection of **Records** sharing a set of **Fields**, defined by an **End user** at runtime.
_Avoid_: sheet, collection

**Field**:
A named, typed attribute of a **Table**, defined by an **End user** at runtime.
_Avoid_: column, attribute, property

**Field type**:
The kind of a **Field** (text, number, checkbox, date, link, url, email), which fixes the **Values** it accepts and their **Normalization**. How a Value is shown to an **End user** is not part of its Field type.
_Avoid_: data type, logical type

**Link**:
A **Field** whose **Value** is an ordered list of **Records** of one **Table**, its target, which may be the Link's own Table.
_Avoid_: relation, reference, foreign key

**Name**:
The lowercase ASCII identifier a client gives a **Table** or **Field**; it is also the Table's or **Column**'s name in SQL. It is unique among the live Tables of a **Document**, or among the live Fields of a Table; a Name another holds is taken.
_Avoid_: alias, slug, physical name

**Engine name**:
A name in SQL that the engine gives, not the client: its own tables, the tables that hold **Links**, the `id`, `version`, `created_at` and `updated_at` **Columns**, and deleted **Tables** and **Columns**. It never equals a **Name**.
_Avoid_: internal name, system name, physical name

**Label**:
The human-readable caption of a **Table** or **Field**, shown to **End users**.
_Avoid_: title, display name

### Data

**Record**:
One entry of a **Table**, holding a **Value** for each of its **Fields**, from its creation until it is deleted. A deleted Record's id is never given to another Record.
_Avoid_: row, item, entry

**Value**:
What a **Record** holds for one **Field**. A Record may hold no Value for a Field, which is different from any Value, including an empty text.

**Query**:
A read of the **Records** of one **Table**, filtered, sorted and cut into a page; it never changes the **Document** and leaves no entry in the **Journal**.
_Avoid_: view, search, find

**Normalization**:
The documented, idempotent mapping from an accepted input to the **Value** the engine stores and returns for a **Field type**.
_Avoid_: conversion, coercion, casting

### Change

**Operation**:
A change to a **Document**, either to its schema (**Tables** and **Fields**) or to the **Records** of one Table; the only way a Document changes. It applies fully or not at all.
_Avoid_: mutation, command, migration

**Batch**:
An **Operation** made of several schema Operations, or of several Record Operations of one Table, applied in order as one.
_Avoid_: transaction, bulk

**Journal**:
The ordered list of **Operations** applied to a **Document**, holding what is needed to reverse each one; it can be pruned, which ends reversal before that point.
_Avoid_: log, history

**Undo**:
An **Operation** that reverses one earlier entry of the **Journal**; it is appended like any other, so undoing an Undo redoes the change.
_Avoid_: rollback, revert

**Conflict**:
The reason a write or an **Undo** is refused: the schema has a newer **Revision** than the client expected, the **Record** has a newer **Version** than the write was based on, the Record to delete is still the target of a **Link**, or what the Undo would restore has changed since.

**Prune**:
To drop all but the latest entries of the **Journal**; entries dropped can no longer be undone, and **Tables** and **Fields** they deleted are removed for good.
_Avoid_: truncate, compact

**Version**:
The mark of a **Record**'s last change; a write to a Record states the Version it was based on and is refused if the Record has changed since. An **Undo** gives the Record back its earlier Version.
_Avoid_: revision (that is the schema's), etag

**Timestamp**:
The moment of a change, in UTC, from the **Document**'s clock; a **Record** has the Timestamp of the change that created it and of the change that gave it its current **Version**. Timestamps never go back as changes follow one another.
_Avoid_: date (that is a **Field type**), datetime, mtime

**Revision**:
The version of a **Document**'s schema; it grows with every schema **Operation** and never decreases.
_Avoid_: version

### Project

**Guarantee**:
A verifiable statement about the engine's behavior, proven by a test across the whole path from client to client; the only unit by which tablecore grows.
_Avoid_: feature, requirement

**Host application**:
The program that embeds tablecore and decides which **Document** to open and who may change it.
_Avoid_: server, app, client

**End user**:
A person who creates **Tables**, **Fields** and **Records** through a **Host application**.
_Avoid_: user
