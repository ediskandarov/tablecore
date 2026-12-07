import {
  type FieldId,
  fieldId,
  type FieldInput,
  type FieldMetadata,
  fieldMetadata,
  type Name,
  type Seq,
  seq,
  type TableId,
  tableId,
  type TableMetadata,
  tableMetadata,
} from "@tablecore/schema";
import { z } from "zod";

import { UnknownIdError } from "./errors.ts";
import {
  type ColumnField,
  dropLinkTable,
  type Holding,
  isColumnField,
  isLinkField,
  type LinkField,
} from "./links.ts";
import {
  inOrder,
  quote,
  type Sql,
  sql,
  type Sqlite,
  type SqlRow,
  type SqlValue,
} from "./sqlite.ts";

const tables = quote("_tables");
const fields = quote("_fields");

export const createMetadata = async (db: Sqlite) => {
  await db.run(
    sql`CREATE TABLE IF NOT EXISTS ${tables} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      label TEXT NOT NULL,
      deleted_seq INTEGER
    )`,
  );
  await db.run(
    sql`CREATE TABLE IF NOT EXISTS ${fields} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_id INTEGER NOT NULL REFERENCES ${tables} (id),
      name TEXT NOT NULL,
      label TEXT NOT NULL,
      field_type TEXT NOT NULL,
      target_table_id INTEGER REFERENCES ${tables} (id),
      deleted_seq INTEGER
    )`,
  );
};

export const insertTable = async (db: Sqlite, table: { name: Name; label: string }) => {
  const { lastInsertRowid } = await db.run(sql`INSERT INTO ${tables} (name, label) VALUES (?, ?)`, [
    table.name,
    table.label,
  ]);
  return tableId.parse(lastInsertRowid);
};

export const insertField = async (db: Sqlite, table: TableId, field: FieldInput) => {
  const { lastInsertRowid } = await db.run(
    sql`INSERT INTO ${fields} (table_id, name, label, field_type, target_table_id) VALUES (?, ?, ?, ?, ?)`,
    [
      table,
      field.name,
      field.label,
      field.fieldType,
      isLinkField(field) ? field.targetTableId : null,
    ],
  );
  return fieldId.parse(lastInsertRowid);
};

export const updateTable = (db: Sqlite, table: TableId, update: { name: Name; label: string }) =>
  db.run(sql`UPDATE ${tables} SET name = ?, label = ? WHERE id = ?`, [
    update.name,
    update.label,
    table,
  ]);

export const updateField = (db: Sqlite, field: FieldId, update: { name: Name; label: string }) =>
  db.run(sql`UPDATE ${fields} SET name = ?, label = ? WHERE id = ?`, [
    update.name,
    update.label,
    field,
  ]);

type Lifecycle = "live" | "deleted";

const lifecycleIs: Record<Lifecycle, Sql> = {
  live: sql`deleted_seq IS NULL`,
  deleted: sql`deleted_seq IS NOT NULL`,
};

const fieldColumns = sql`id, name, label, field_type AS fieldType, target_table_id AS targetTableId`;

const fieldMetadataOf = ({ targetTableId, ...row }: SqlRow) =>
  fieldMetadata.parse(targetTableId === null ? row : { ...row, targetTableId });

const fieldsIn = async (db: Sqlite, table: TableId, lifecycle: Lifecycle) =>
  (
    await db.all(
      sql`SELECT ${fieldColumns} FROM ${fields} WHERE table_id = ? AND ${lifecycleIs[lifecycle]} ORDER BY id`,
      [table],
    )
  ).map(fieldMetadataOf);

export const listLinkFields = async (db: Sqlite) =>
  (
    await db.all(
      sql`SELECT ${fieldColumns}, table_id AS tableId, deleted_seq IS NULL AND table_id IN (SELECT id FROM ${tables} WHERE ${lifecycleIs.live}) AS live
        FROM ${fields} WHERE field_type = 'link' ORDER BY id`,
    )
  ).flatMap(({ tableId: table, live, ...row }) => {
    const field = fieldMetadataOf(row);
    return isLinkField(field) ? [{ tableId: tableId.parse(table), field, live: live === 1 }] : [];
  });

export const liveLinkFieldsInto = async (db: Sqlite, target: TableId): Promise<Holding[]> =>
  (await listLinkFields(db)).flatMap(({ live, ...holding }) =>
    live && holding.field.targetTableId === target ? [holding] : [],
  );

export const linkFieldsInto = async (db: Sqlite, target: TableId) =>
  (await liveLinkFieldsInto(db, target)).filter(({ tableId }) => tableId !== target);

const liveFieldsOf = (db: Sqlite, table: TableId) => fieldsIn(db, table, "live");

export const deletedFieldsOf = (db: Sqlite, table: TableId) => fieldsIn(db, table, "deleted");

const tableMetadataOf = async (db: Sqlite, row: SqlRow): Promise<TableMetadata> =>
  tableMetadata.parse({ ...row, fields: await liveFieldsOf(db, tableId.parse(row["id"])) });

const tablesIn = async (db: Sqlite, lifecycle: Lifecycle) => {
  const rows = await db.all(
    sql`SELECT id, name, label FROM ${tables} WHERE ${lifecycleIs[lifecycle]} ORDER BY id`,
  );
  return inOrder(rows, (row) => tableMetadataOf(db, row));
};

export const listTables = (db: Sqlite) => tablesIn(db, "live");

export const listDeletedTables = (db: Sqlite) => tablesIn(db, "deleted");

const tableIn = async (db: Sqlite, table: TableId, lifecycle: Lifecycle) => {
  const [row] = await db.all(
    sql`SELECT id, name, label FROM ${tables} WHERE id = ? AND ${lifecycleIs[lifecycle]}`,
    [table],
  );
  return row === undefined ? undefined : tableMetadataOf(db, row);
};

export const liveTable = (db: Sqlite, table: TableId) => tableIn(db, table, "live");

export const isTableLive = async (db: Sqlite, table: TableId) =>
  (await liveTable(db, table)) !== undefined;

const exists = async (db: Sqlite, statement: Sql, params: readonly SqlValue[]) =>
  (await db.all(statement, params)).length > 0;

export const isFieldLive = (db: Sqlite, field: FieldId) =>
  exists(db, sql`SELECT 1 FROM ${fields} WHERE id = ? AND ${lifecycleIs.live}`, [field]);

export const isTableNameTaken = (db: Sqlite, name: Name) =>
  exists(db, sql`SELECT 1 FROM ${tables} WHERE name = ? AND ${lifecycleIs.live}`, [name]);

export const isFieldNameTaken = (db: Sqlite, table: TableId, name: Name) =>
  exists(db, sql`SELECT 1 FROM ${fields} WHERE table_id = ? AND name = ? AND ${lifecycleIs.live}`, [
    table,
    name,
  ]);

export const findTable = async (db: Sqlite, table: TableId): Promise<TableMetadata> => {
  const found = await liveTable(db, table);
  if (found === undefined) throw new UnknownIdError("table", table);
  return found;
};

export const findField = async (
  db: Sqlite,
  field: FieldId,
): Promise<{ table: TableMetadata; field: FieldMetadata }> => {
  const [row] = await db.all(sql`SELECT table_id FROM ${fields} WHERE id = ?`, [field]);
  const table = row === undefined ? undefined : await liveTable(db, tableId.parse(row["table_id"]));
  const found = table?.fields.find(({ id }) => id === field);
  if (table === undefined || found === undefined) throw new UnknownIdError("field", field);
  return { table, field: found };
};

export const findDeletedTable = async (db: Sqlite, table: TableId): Promise<TableMetadata> => {
  const found = await tableIn(db, table, "deleted");
  if (found === undefined) throw new UnknownIdError("table", table);
  return found;
};

export const findDeletedField = async (db: Sqlite, table: TableId, field: FieldId) => {
  const found = (await deletedFieldsOf(db, table)).find(({ id }) => id === field);
  if (found === undefined) throw new UnknownIdError("field", field);
  return found;
};

const setDeletedSeq = (db: Sqlite, metadata: Sql, id: TableId | FieldId, seq: Seq | null) =>
  db.run(sql`UPDATE ${metadata} SET deleted_seq = ? WHERE id = ?`, [seq, id]);

export const markTableDeleted = (db: Sqlite, table: TableId, seq: Seq) =>
  setDeletedSeq(db, tables, table, seq);

export const markTableRestored = (db: Sqlite, table: TableId) =>
  setDeletedSeq(db, tables, table, null);

export const markFieldDeleted = (db: Sqlite, field: FieldId, seq: Seq) =>
  setDeletedSeq(db, fields, field, seq);

export const markFieldRestored = (db: Sqlite, field: FieldId) =>
  setDeletedSeq(db, fields, field, null);

export type DeletedTableName = `_table_${number}`;

export type DeletedColumnName = `_field_${number}`;

export const deletedTableName = (table: TableId): DeletedTableName => `_table_${table}`;

export const deletedColumnName = (field: FieldId): DeletedColumnName => `_field_${field}`;

type FieldColumn = { field: ColumnField; column: Name | DeletedColumnName };

export const fieldColumnsOf = async (db: Sqlite, table: TableMetadata): Promise<FieldColumn[]> => [
  ...table.fields.filter(isColumnField).map((field) => ({ field, column: field.name })),
  ...(await deletedFieldsOf(db, table.id))
    .filter(isColumnField)
    .map((field) => ({ field, column: deletedColumnName(field.id) })),
];

export const linkFieldsOf = async (db: Sqlite, table: TableMetadata): Promise<LinkField[]> => [
  ...table.fields.filter(isLinkField),
  ...(await deletedFieldsOf(db, table.id)).filter(isLinkField),
];

const linkFieldIdsOfTable = async (db: Sqlite, table: TableId) =>
  (
    await db.all(sql`SELECT id FROM ${fields} WHERE field_type = 'link' AND table_id = ?`, [table])
  ).map((row) => fieldId.parse(row["id"]));

const isLinkFieldId = (db: Sqlite, field: FieldId) =>
  exists(db, sql`SELECT 1 FROM ${fields} WHERE field_type = 'link' AND id = ?`, [field]);

const softDelete = z.object({ tableId, fieldId: fieldId.nullable(), seq });

export type SoftDelete = z.output<typeof softDelete>;

export const listSoftDeletes = async (db: Sqlite) =>
  (
    await db.all(
      sql`SELECT id AS tableId, NULL AS fieldId, deleted_seq AS seq FROM ${tables}
        WHERE deleted_seq IS NOT NULL
      UNION ALL
      SELECT table_id AS tableId, id AS fieldId, deleted_seq AS seq FROM ${fields}
        WHERE deleted_seq IS NOT NULL
      ORDER BY tableId, fieldId`,
    )
  ).map((row) => softDelete.parse(row));

const physicalTableName = async (db: Sqlite, table: TableId) =>
  (await liveTable(db, table))?.name ?? deletedTableName(table);

export const removeSoftDeletes = async (db: Sqlite, softDeletes: readonly SoftDelete[]) => {
  for (const { tableId, fieldId } of softDeletes) {
    if (fieldId === null) {
      for (const link of await linkFieldIdsOfTable(db, tableId)) await dropLinkTable(db, link);
      await db.run(sql`DROP TABLE ${quote(deletedTableName(tableId))}`);
      await db.run(sql`DELETE FROM ${fields} WHERE table_id = ?`, [tableId]);
      await db.run(sql`DELETE FROM ${tables} WHERE id = ?`, [tableId]);
    } else if (await exists(db, sql`SELECT 1 FROM ${tables} WHERE id = ?`, [tableId])) {
      if (await isLinkFieldId(db, fieldId)) {
        await dropLinkTable(db, fieldId);
      } else {
        await db.run(
          sql`ALTER TABLE ${quote(await physicalTableName(db, tableId))} DROP COLUMN ${quote(deletedColumnName(fieldId))}`,
        );
      }
      await db.run(sql`DELETE FROM ${fields} WHERE id = ?`, [fieldId]);
    }
  }
};
