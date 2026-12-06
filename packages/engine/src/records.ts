import {
  type FieldId,
  type FieldMetadata,
  type RecordId,
  recordId,
  type Seq,
  type TableMetadata,
  type Timestamp,
  timestamp,
  type Version,
  version,
} from "@tablecore/schema";

import { type StoredValue, storedValue, type StoredValues } from "./actions.ts";
import { placeholderOf } from "./codecs.ts";
import { UnknownIdError } from "./errors.ts";
import { deleteLinks, isColumnField, isLinkField, readLinks, writeLinks } from "./links.ts";
import { fieldColumnsOf, linkFieldsOf } from "./metadata.ts";
import { joinSql, quote, sql, type Sqlite } from "./sqlite.ts";

export const idColumn = quote("id");

export const versionColumn = quote("version");

export const createdAtColumn = quote("created_at");

export const updatedAtColumn = quote("updated_at");

export const versionAt = (seq: Seq): Version => version.parse(seq);

export const findVersion = (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
): Version | undefined => {
  const [row] = db.all(
    sql`SELECT ${versionColumn} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
    [recordId],
  );
  return row === undefined ? undefined : version.parse(row["version"]);
};

export const versionOf = (db: Sqlite, table: TableMetadata, recordId: RecordId): Version => {
  const found = findVersion(db, table, recordId);
  if (found === undefined) throw new UnknownIdError("record", recordId);
  return found;
};

export const recordIdsOf = (db: Sqlite, table: TableMetadata) =>
  db.all(sql`SELECT ${idColumn} FROM ${quote(table.name)}`).map((row) => recordId.parse(row["id"]));

export const recordsChangedAfter = (db: Sqlite, table: TableMetadata, after: Seq) =>
  db
    .all(
      sql`SELECT ${idColumn}, ${versionColumn} FROM ${quote(table.name)} WHERE ${versionColumn} > ? ORDER BY ${idColumn}`,
      [after],
    )
    .map((row) => ({
      recordId: recordId.parse(row["id"]),
      version: version.parse(row["version"]),
    }));

export type Times = { createdAt: Timestamp; updatedAt: Timestamp };

export const timesOf = (db: Sqlite, table: TableMetadata, recordId: RecordId): Times => {
  const [row] = db.all(
    sql`SELECT ${createdAtColumn}, ${updatedAtColumn} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
    [recordId],
  );
  if (row === undefined) throw new UnknownIdError("record", recordId);
  return {
    createdAt: timestamp.parse(row["created_at"]),
    updatedAt: timestamp.parse(row["updated_at"]),
  };
};

export const setVersion = (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  newVersion: Version,
  updatedAt: Timestamp,
) =>
  db.run(
    sql`UPDATE ${quote(table.name)} SET ${versionColumn} = ?, ${updatedAtColumn} = ? WHERE ${idColumn} = ?`,
    [newVersion, updatedAt, recordId],
  );

const fieldOf = (table: TableMetadata, fieldId: FieldId): FieldMetadata => {
  const field = table.fields.find(({ id }) => id === fieldId);
  if (field === undefined) throw new UnknownIdError("field", fieldId);
  return field;
};

type Written = { field: FieldMetadata; value: StoredValue };

const columnValue = (value: StoredValue) => {
  if (Array.isArray(value)) throw new TypeError("a Column holds no list");
  return value;
};

const linkValue = (value: StoredValue) => {
  if (!Array.isArray(value)) throw new TypeError("a Link holds a list");
  return value;
};

const splitWritten = (written: readonly Written[]) => ({
  columns: written.flatMap(({ field, value }) =>
    isColumnField(field) ? [{ field, value: columnValue(value) }] : [],
  ),
  links: written.flatMap(({ field, value }) =>
    isLinkField(field) ? [{ field, value: linkValue(value) }] : [],
  ),
});

const writtenOf = (table: TableMetadata, values: StoredValues): Written[] =>
  values.map(([fieldId, value]) => ({ field: fieldOf(table, fieldId), value }));

const readValues = (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  fieldIds: readonly FieldId[],
): StoredValues => {
  const fields = fieldIds.map((fieldId) => fieldOf(table, fieldId));
  if (fields.length === 0) return [];
  const columns = fields.filter(isColumnField);
  const [row] = db.all(
    sql`SELECT ${joinSql([idColumn, ...columns.map(({ name }) => quote(name))])} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
    [recordId],
  );
  if (row === undefined) throw new UnknownIdError("record", recordId);
  return fields.map((field) => [
    field.id,
    isLinkField(field) ? readLinks(db, field.id, recordId) : storedValue.parse(row[field.name]),
  ]);
};

const writeValues = (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  values: StoredValues,
) => {
  const { columns, links } = splitWritten(writtenOf(table, values));
  if (columns.length > 0) {
    const assignments = columns.map(
      ({ field }) => sql`${quote(field.name)} = ${placeholderOf(field.fieldType)}`,
    );
    db.run(sql`UPDATE ${quote(table.name)} SET ${joinSql(assignments)} WHERE ${idColumn} = ?`, [
      ...columns.map(({ value }) => value),
      recordId,
    ]);
  }
  for (const { field, value } of links) writeLinks(db, field.id, recordId, value);
};

export const replaceValues = (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  values: StoredValues,
): StoredValues => {
  const old = readValues(
    db,
    table,
    recordId,
    values.map(([fieldId]) => fieldId),
  );
  writeValues(db, table, recordId, values);
  return old;
};

export const insertRecord = (
  db: Sqlite,
  table: TableMetadata,
  newVersion: Version,
  at: Timestamp,
  values: StoredValues,
) => {
  const { columns, links } = splitWritten(writtenOf(table, values));
  const names = [
    versionColumn,
    createdAtColumn,
    updatedAtColumn,
    ...columns.map(({ field }) => quote(field.name)),
  ];
  const placeholders = [
    sql`?`,
    sql`?`,
    sql`?`,
    ...columns.map(({ field }) => placeholderOf(field.fieldType)),
  ];
  const created = recordId.parse(
    db.run(
      sql`INSERT INTO ${quote(table.name)} (${joinSql(names)}) VALUES (${joinSql(placeholders)})`,
      [newVersion, at, at, ...columns.map(({ value }) => value)],
    ).lastInsertRowid,
  );
  for (const { field, value } of links) writeLinks(db, field.id, created, value);
  return created;
};

export const deleteRow = (db: Sqlite, table: TableMetadata, recordId: RecordId) => {
  const columns = fieldColumnsOf(db, table);
  const [row] = db.all(
    sql`SELECT ${joinSql([versionColumn, createdAtColumn, updatedAtColumn, ...columns.map(({ column }) => quote(column))])} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
    [recordId],
  );
  if (row === undefined) throw new UnknownIdError("record", recordId);
  const links = linkFieldsOf(db, table).map(({ id }): StoredValues[number] => [
    id,
    readLinks(db, id, recordId),
  ]);
  for (const [fieldId] of links) deleteLinks(db, fieldId, recordId);
  db.run(sql`DELETE FROM ${quote(table.name)} WHERE ${idColumn} = ?`, [recordId]);
  return {
    version: version.parse(row["version"]),
    createdAt: timestamp.parse(row["created_at"]),
    updatedAt: timestamp.parse(row["updated_at"]),
    values: [
      ...columns.map(({ field, column }): StoredValues[number] => [
        field.id,
        storedValue.parse(row[column]),
      ]),
      ...links,
    ],
  };
};

export const insertRow = (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  restoredVersion: Version,
  { createdAt, updatedAt }: Times,
  values: StoredValues,
) => {
  const columns = fieldColumnsOf(db, table);
  const linkFields = linkFieldsOf(db, table);
  const written = values.flatMap(([fieldId, value]) => {
    const found = columns.find(({ field }) => field.id === fieldId);
    return found === undefined ? [] : [{ ...found, value: columnValue(value) }];
  });
  const names = [
    idColumn,
    versionColumn,
    createdAtColumn,
    updatedAtColumn,
    ...written.map(({ column }) => quote(column)),
  ];
  const placeholders = [
    sql`?`,
    sql`?`,
    sql`?`,
    sql`?`,
    ...written.map(({ field }) => placeholderOf(field.fieldType)),
  ];
  db.run(
    sql`INSERT INTO ${quote(table.name)} (${joinSql(names)}) VALUES (${joinSql(placeholders)})`,
    [recordId, restoredVersion, createdAt, updatedAt, ...written.map(({ value }) => value)],
  );
  for (const [fieldId, value] of values) {
    if (linkFields.some(({ id }) => id === fieldId)) {
      writeLinks(db, fieldId, recordId, linkValue(value));
    }
  }
};
