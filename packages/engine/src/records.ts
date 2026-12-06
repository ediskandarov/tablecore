import {
  type FieldId,
  type FieldMetadata,
  type RecordId,
  recordId,
  type Seq,
  type TableMetadata,
  type Version,
  version,
} from "@tablecore/schema";

import { storedValue, type StoredValues } from "./actions.ts";
import { placeholderOf } from "./codecs.ts";
import { UnknownIdError } from "./errors.ts";
import { fieldColumnsOf } from "./metadata.ts";
import { joinSql, quote, sql, type Sqlite } from "./sqlite.ts";

export const idColumn = quote("id");

export const versionColumn = quote("version");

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

export const setVersion = (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  newVersion: Version,
) =>
  db.run(sql`UPDATE ${quote(table.name)} SET ${versionColumn} = ? WHERE ${idColumn} = ?`, [
    newVersion,
    recordId,
  ]);

const fieldOf = (table: TableMetadata, fieldId: FieldId): FieldMetadata => {
  const field = table.fields.find(({ id }) => id === fieldId);
  if (field === undefined) throw new UnknownIdError("field", fieldId);
  return field;
};

const readValues = (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  fieldIds: readonly FieldId[],
): StoredValues => {
  const fields = fieldIds.map((fieldId) => fieldOf(table, fieldId));
  if (fields.length === 0) return [];
  const [row] = db.all(
    sql`SELECT ${joinSql(fields.map(({ name }) => quote(name)))} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
    [recordId],
  );
  if (row === undefined) throw new UnknownIdError("record", recordId);
  return fields.map((field) => [field.id, storedValue.parse(row[field.name])]);
};

const writeValues = (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  values: StoredValues,
) => {
  if (values.length === 0) return;
  const assignments = values.map(([fieldId]) => {
    const field = fieldOf(table, fieldId);
    return sql`${quote(field.name)} = ${placeholderOf(field.fieldType)}`;
  });
  db.run(sql`UPDATE ${quote(table.name)} SET ${joinSql(assignments)} WHERE ${idColumn} = ?`, [
    ...values.map(([, value]) => value),
    recordId,
  ]);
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
  values: StoredValues,
) => {
  const fields = values.map(([fieldId]) => fieldOf(table, fieldId));
  const names = [versionColumn, ...fields.map(({ name }) => quote(name))];
  const placeholders = [sql`?`, ...fields.map(({ fieldType }) => placeholderOf(fieldType))];
  return recordId.parse(
    db.run(
      sql`INSERT INTO ${quote(table.name)} (${joinSql(names)}) VALUES (${joinSql(placeholders)})`,
      [newVersion, ...values.map(([, value]) => value)],
    ).lastInsertRowid,
  );
};

export const deleteRow = (db: Sqlite, table: TableMetadata, recordId: RecordId) => {
  const columns = fieldColumnsOf(db, table);
  const [row] = db.all(
    sql`SELECT ${joinSql([versionColumn, ...columns.map(({ column }) => quote(column))])} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
    [recordId],
  );
  if (row === undefined) throw new UnknownIdError("record", recordId);
  db.run(sql`DELETE FROM ${quote(table.name)} WHERE ${idColumn} = ?`, [recordId]);
  return {
    version: version.parse(row["version"]),
    values: columns.map(({ field, column }): StoredValues[number] => [
      field.id,
      storedValue.parse(row[column]),
    ]),
  };
};

export const insertRow = (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  restoredVersion: Version,
  values: StoredValues,
) => {
  const columns = fieldColumnsOf(db, table);
  const written = values.flatMap(([fieldId, value]) => {
    const found = columns.find(({ field }) => field.id === fieldId);
    return found === undefined ? [] : [{ ...found, value }];
  });
  const names = [idColumn, versionColumn, ...written.map(({ column }) => quote(column))];
  const placeholders = [
    sql`?`,
    sql`?`,
    ...written.map(({ field }) => placeholderOf(field.fieldType)),
  ];
  db.run(
    sql`INSERT INTO ${quote(table.name)} (${joinSql(names)}) VALUES (${joinSql(placeholders)})`,
    [recordId, restoredVersion, ...written.map(({ value }) => value)],
  );
};
