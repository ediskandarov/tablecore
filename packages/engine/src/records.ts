import {
  type EngineColumn,
  engineColumn,
  engineColumns,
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

import {
  type ActionOf,
  type RecordTimes,
  recordTimes,
  type StoredValue,
  storedValue,
  type StoredValues,
} from "./actions.ts";
import { placeholderOf } from "./codecs.ts";
import { UnknownIdError } from "./errors.ts";
import { deleteLinks, isColumnField, isLinkField, readLinks, writeLinks } from "./links.ts";
import { fieldColumnsOf, linkFieldsOf } from "./metadata.ts";
import { inOrder, joinSql, quote, type Sql, sql, type Sqlite, type SqlValue } from "./sqlite.ts";

export const idColumn = quote(engineColumn.id);

export const versionColumn = quote(engineColumn.version);

export const updatedAtColumn = quote(engineColumn.updatedAt);

export const engineColumnsSql = engineColumns.map(quote);

export const versionAt = (seq: Seq): Version => version.parse(seq);

export const findVersion = async (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
): Promise<Version | undefined> => {
  const [row] = await db.all(
    sql`SELECT ${versionColumn} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
    [recordId],
  );
  return row === undefined ? undefined : version.parse(row[engineColumn.version]);
};

export const versionOf = async (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
): Promise<Version> => {
  const found = await findVersion(db, table, recordId);
  if (found === undefined) throw new UnknownIdError("record", recordId);
  return found;
};

export const recordIdsOf = async (db: Sqlite, table: TableMetadata) =>
  (await db.all(sql`SELECT ${idColumn} FROM ${quote(table.name)}`)).map((row) =>
    recordId.parse(row[engineColumn.id]),
  );

export const recordsChangedAfter = async (db: Sqlite, table: TableMetadata, after: Seq) =>
  (
    await db.all(
      sql`SELECT ${idColumn}, ${versionColumn} FROM ${quote(table.name)} WHERE ${versionColumn} > ? ORDER BY ${idColumn}`,
      [after],
    )
  ).map((row) => ({
    recordId: recordId.parse(row[engineColumn.id]),
    version: version.parse(row[engineColumn.version]),
  }));

export const updatedAtOf = async (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
): Promise<Timestamp> => {
  const [row] = await db.all(
    sql`SELECT ${updatedAtColumn} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
    [recordId],
  );
  if (row === undefined) throw new UnknownIdError("record", recordId);
  return timestamp.parse(row[engineColumn.updatedAt]);
};

export const markWritten = (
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

const readValues = async (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  fieldIds: readonly FieldId[],
): Promise<StoredValues> => {
  const fields = fieldIds.map((fieldId) => fieldOf(table, fieldId));
  if (fields.length === 0) return [];
  const columns = fields.filter(isColumnField);
  const [row] = await db.all(
    sql`SELECT ${joinSql([idColumn, ...columns.map(({ name }) => quote(name))])} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
    [recordId],
  );
  if (row === undefined) throw new UnknownIdError("record", recordId);
  return inOrder(fields, async (field): Promise<StoredValues[number]> => [
    field.id,
    isLinkField(field)
      ? await readLinks(db, field.id, recordId)
      : storedValue.parse(row[field.name]),
  ]);
};

const writeValues = async (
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
    await db.run(
      sql`UPDATE ${quote(table.name)} SET ${joinSql(assignments)} WHERE ${idColumn} = ?`,
      [...columns.map(({ value }) => value), recordId],
    );
  }
  for (const { field, value } of links) await writeLinks(db, field.id, recordId, value);
};

export const replaceValues = async (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  values: StoredValues,
): Promise<StoredValues> => {
  const old = await readValues(
    db,
    table,
    recordId,
    values.map(([fieldId]) => fieldId),
  );
  await writeValues(db, table, recordId, values);
  return old;
};

type EngineValues = { id: RecordId | null; version: Version } & RecordTimes;

type ColumnWrite = { column: Sql; placeholder: Sql; value: SqlValue };

const insertInto = async (
  db: Sqlite,
  table: TableMetadata,
  { id, version: written, createdAt, updatedAt }: EngineValues,
  columns: readonly ColumnWrite[],
) => {
  const engineValues: Record<EngineColumn, SqlValue> = {
    [engineColumn.id]: id,
    [engineColumn.version]: written,
    [engineColumn.createdAt]: createdAt,
    [engineColumn.updatedAt]: updatedAt,
  };
  const names = [...engineColumnsSql, ...columns.map(({ column }) => column)];
  const placeholders = [
    ...engineColumns.map(() => sql`?`),
    ...columns.map(({ placeholder }) => placeholder),
  ];
  const { lastInsertRowid } = await db.run(
    sql`INSERT INTO ${quote(table.name)} (${joinSql(names)}) VALUES (${joinSql(placeholders)})`,
    [...engineColumns.map((name) => engineValues[name]), ...columns.map(({ value }) => value)],
  );
  return recordId.parse(lastInsertRowid);
};

export const insertRecord = async (
  db: Sqlite,
  table: TableMetadata,
  newVersion: Version,
  at: Timestamp,
  values: StoredValues,
) => {
  const { columns, links } = splitWritten(writtenOf(table, values));
  const created = await insertInto(
    db,
    table,
    { id: null, version: newVersion, createdAt: at, updatedAt: at },
    columns.map(({ field, value }) => ({
      column: quote(field.name),
      placeholder: placeholderOf(field.fieldType),
      value,
    })),
  );
  for (const { field, value } of links) await writeLinks(db, field.id, created, value);
  return created;
};

export const deleteRow = async (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
): Promise<ActionOf<"insertRecord">> => {
  const columns = await fieldColumnsOf(db, table);
  const [row] = await db.all(
    sql`SELECT ${joinSql([...engineColumnsSql, ...columns.map(({ column }) => quote(column))])} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
    [recordId],
  );
  if (row === undefined) throw new UnknownIdError("record", recordId);
  const links = await inOrder(
    await linkFieldsOf(db, table),
    async ({ id }): Promise<StoredValues[number]> => [id, await readLinks(db, id, recordId)],
  );
  for (const [fieldId] of links) await deleteLinks(db, fieldId, recordId);
  await db.run(sql`DELETE FROM ${quote(table.name)} WHERE ${idColumn} = ?`, [recordId]);
  return {
    type: "insertRecord",
    tableId: table.id,
    recordId,
    version: version.parse(row[engineColumn.version]),
    ...recordTimes.parse({
      createdAt: row[engineColumn.createdAt],
      updatedAt: row[engineColumn.updatedAt],
    }),
    values: [
      ...columns.map(({ field, column }): StoredValues[number] => [
        field.id,
        storedValue.parse(row[column]),
      ]),
      ...links,
    ],
  };
};

export const insertRow = async (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  restoredVersion: Version,
  times: RecordTimes,
  values: StoredValues,
) => {
  const columns = await fieldColumnsOf(db, table);
  const linkFields = await linkFieldsOf(db, table);
  const written = values.flatMap(([fieldId, value]) => {
    const found = columns.find(({ field }) => field.id === fieldId);
    return found === undefined ? [] : [{ ...found, value: columnValue(value) }];
  });
  await insertInto(
    db,
    table,
    { id: recordId, version: restoredVersion, ...times },
    written.map(({ column, field, value }) => ({
      column: quote(column),
      placeholder: placeholderOf(field.fieldType),
      value,
    })),
  );
  for (const [fieldId, value] of values) {
    if (linkFields.some(({ id }) => id === fieldId)) {
      await writeLinks(db, fieldId, recordId, linkValue(value));
    }
  }
};
