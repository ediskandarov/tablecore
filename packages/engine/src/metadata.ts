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
import { journal } from "./journal.ts";
import { quote, type Sqlite, type SqlRow } from "./sqlite.ts";

const tables = quote("_tables");
const fields = quote("_fields");

export const createMetadata = (db: Sqlite) => {
  db.run(
    `CREATE TABLE IF NOT EXISTS ${tables} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      label TEXT NOT NULL,
      deleted_seq INTEGER
    )`,
  );
  db.run(
    `CREATE TABLE IF NOT EXISTS ${fields} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_id INTEGER NOT NULL REFERENCES ${tables} (id),
      name TEXT NOT NULL,
      label TEXT NOT NULL,
      field_type TEXT NOT NULL,
      deleted_seq INTEGER
    )`,
  );
};

export const insertTable = (db: Sqlite, table: { name: Name; label: string }) =>
  tableId.parse(
    db.run(`INSERT INTO ${tables} (name, label) VALUES (?, ?)`, [table.name, table.label])
      .lastInsertRowid,
  );

export const insertField = (db: Sqlite, table: TableId, field: FieldInput) =>
  fieldId.parse(
    db.run(`INSERT INTO ${fields} (table_id, name, label, field_type) VALUES (?, ?, ?, ?)`, [
      table,
      field.name,
      field.label,
      field.fieldType,
    ]).lastInsertRowid,
  );

export const updateTable = (db: Sqlite, table: TableId, update: { name: Name; label: string }) =>
  db.run(`UPDATE ${tables} SET name = ?, label = ? WHERE id = ?`, [
    update.name,
    update.label,
    table,
  ]);

export const updateField = (db: Sqlite, field: FieldId, update: { name: Name; label: string }) =>
  db.run(`UPDATE ${fields} SET name = ?, label = ? WHERE id = ?`, [
    update.name,
    update.label,
    field,
  ]);

type Lifecycle = "live" | "deleted";

const lifecycleIs: Record<Lifecycle, string> = {
  live: "deleted_seq IS NULL",
  deleted: "deleted_seq IS NOT NULL",
};

const fieldsIn = (db: Sqlite, table: TableId, lifecycle: Lifecycle) =>
  db
    .all(
      `SELECT id, name, label, field_type AS fieldType FROM ${fields} WHERE table_id = ? AND ${lifecycleIs[lifecycle]} ORDER BY id`,
      [table],
    )
    .map((row) => fieldMetadata.parse(row));

const liveFieldsOf = (db: Sqlite, table: TableId) => fieldsIn(db, table, "live");

export const deletedFieldsOf = (db: Sqlite, table: TableId) => fieldsIn(db, table, "deleted");

const tableMetadataOf = (db: Sqlite, row: SqlRow): TableMetadata =>
  tableMetadata.parse({ ...row, fields: liveFieldsOf(db, tableId.parse(row["id"])) });

const tablesIn = (db: Sqlite, lifecycle: Lifecycle) =>
  db
    .all(`SELECT id, name, label FROM ${tables} WHERE ${lifecycleIs[lifecycle]} ORDER BY id`)
    .map((row) => tableMetadataOf(db, row));

export const listTables = (db: Sqlite) => tablesIn(db, "live");

export const listDeletedTables = (db: Sqlite) => tablesIn(db, "deleted");

const tableIn = (db: Sqlite, table: TableId, lifecycle: Lifecycle) => {
  const [row] = db.all(
    `SELECT id, name, label FROM ${tables} WHERE id = ? AND ${lifecycleIs[lifecycle]}`,
    [table],
  );
  return row === undefined ? undefined : tableMetadataOf(db, row);
};

const liveTable = (db: Sqlite, table: TableId) => tableIn(db, table, "live");

export const isTableLive = (db: Sqlite, table: TableId) => liveTable(db, table) !== undefined;

export const isFieldLive = (db: Sqlite, field: FieldId) =>
  db.all(`SELECT 1 FROM ${fields} WHERE id = ? AND ${lifecycleIs.live}`, [field]).length > 0;

export const isTableNameTaken = (db: Sqlite, name: Name) =>
  db.all(`SELECT 1 FROM ${tables} WHERE name = ? AND ${lifecycleIs.live}`, [name]).length > 0;

export const isFieldNameTaken = (db: Sqlite, table: TableId, name: Name) =>
  db.all(`SELECT 1 FROM ${fields} WHERE table_id = ? AND name = ? AND ${lifecycleIs.live}`, [
    table,
    name,
  ]).length > 0;

export const findTable = (db: Sqlite, table: TableId): TableMetadata => {
  const found = liveTable(db, table);
  if (found === undefined) throw new UnknownIdError("table", table);
  return found;
};

export const findField = (
  db: Sqlite,
  field: FieldId,
): { table: TableMetadata; field: FieldMetadata } => {
  const [row] = db.all(`SELECT table_id FROM ${fields} WHERE id = ?`, [field]);
  const table = row === undefined ? undefined : liveTable(db, tableId.parse(row["table_id"]));
  const found = table?.fields.find(({ id }) => id === field);
  if (table === undefined || found === undefined) throw new UnknownIdError("field", field);
  return { table, field: found };
};

export const findDeletedTable = (db: Sqlite, table: TableId): TableMetadata => {
  const found = tableIn(db, table, "deleted");
  if (found === undefined) throw new UnknownIdError("table", table);
  return found;
};

export const findDeletedField = (db: Sqlite, table: TableId, field: FieldId) => {
  const found = deletedFieldsOf(db, table).find(({ id }) => id === field);
  if (found === undefined) throw new UnknownIdError("field", field);
  return found;
};

const setDeletedSeq = (db: Sqlite, metadata: string, id: TableId | FieldId, seq: Seq | null) =>
  db.run(`UPDATE ${metadata} SET deleted_seq = ? WHERE id = ?`, [seq, id]);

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

type FieldColumn = { field: FieldMetadata; column: Name | DeletedColumnName };

export const fieldColumnsOf = (db: Sqlite, table: TableMetadata): FieldColumn[] => [
  ...table.fields.map((field) => ({ field, column: field.name })),
  ...deletedFieldsOf(db, table.id).map((field) => ({ field, column: deletedColumnName(field.id) })),
];

const softDelete = z.object({ tableId, fieldId: fieldId.nullable(), seq });

export const softDeletesOutsideJournal = (db: Sqlite) =>
  db
    .all(
      `SELECT id AS tableId, NULL AS fieldId, deleted_seq AS seq FROM ${tables}
        WHERE deleted_seq IS NOT NULL AND deleted_seq NOT IN (SELECT seq FROM ${journal})
      UNION ALL
      SELECT table_id AS tableId, id AS fieldId, deleted_seq AS seq FROM ${fields}
        WHERE deleted_seq IS NOT NULL AND deleted_seq NOT IN (SELECT seq FROM ${journal})
      ORDER BY tableId, fieldId`,
    )
    .map((row) => softDelete.parse(row));

const physicalTableName = (db: Sqlite, table: TableId) =>
  liveTable(db, table)?.name ?? deletedTableName(table);

export const removeSoftDeletesOutsideJournal = (db: Sqlite) => {
  for (const { tableId, fieldId } of softDeletesOutsideJournal(db)) {
    if (fieldId === null) {
      db.run(`DROP TABLE ${quote(deletedTableName(tableId))}`);
      db.run(`DELETE FROM ${fields} WHERE table_id = ?`, [tableId]);
      db.run(`DELETE FROM ${tables} WHERE id = ?`, [tableId]);
    } else if (db.all(`SELECT 1 FROM ${tables} WHERE id = ?`, [tableId]).length > 0) {
      db.run(
        `ALTER TABLE ${quote(physicalTableName(db, tableId))} DROP COLUMN ${quote(deletedColumnName(fieldId))}`,
      );
      db.run(`DELETE FROM ${fields} WHERE id = ?`, [fieldId]);
    }
  }
};
