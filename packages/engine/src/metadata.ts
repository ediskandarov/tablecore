import {
  type FieldId,
  type FieldInput,
  type FieldMetadata,
  fieldMetadata,
  type Name,
  type TableId,
  type TableMetadata,
  tableMetadata,
} from "@tablecore/schema";

import { UnknownIdError } from "./errors.ts";
import { quote, type Sqlite } from "./sqlite.ts";

const tables = quote("_tables");
const fields = quote("_fields");

export const createMetadata = (db: Sqlite) => {
  db.run(
    `CREATE TABLE IF NOT EXISTS ${tables} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      label TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0
    )`,
  );
  db.run(
    `CREATE TABLE IF NOT EXISTS ${fields} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_id INTEGER NOT NULL REFERENCES ${tables} (id),
      name TEXT NOT NULL,
      label TEXT NOT NULL,
      field_type TEXT NOT NULL,
      deleted INTEGER NOT NULL DEFAULT 0
    )`,
  );
};

export const insertTable = (db: Sqlite, table: { name: Name; label: string }) =>
  db.run(`INSERT INTO ${tables} (name, label) VALUES (?, ?)`, [table.name, table.label])
    .lastInsertRowid;

export const insertField = (db: Sqlite, tableId: number, field: FieldInput) =>
  db.run(`INSERT INTO ${fields} (table_id, name, label, field_type) VALUES (?, ?, ?, ?)`, [
    tableId,
    field.name,
    field.label,
    field.fieldType,
  ]).lastInsertRowid;

export const updateTable = (db: Sqlite, tableId: TableId, table: { name: Name; label: string }) =>
  db.run(`UPDATE ${tables} SET name = ?, label = ? WHERE id = ?`, [
    table.name,
    table.label,
    tableId,
  ]);

export const updateField = (db: Sqlite, fieldId: FieldId, field: { name: Name; label: string }) =>
  db.run(`UPDATE ${fields} SET name = ?, label = ? WHERE id = ?`, [
    field.name,
    field.label,
    fieldId,
  ]);

const live = 0;
const deleted = 1;

const fieldsOf = (db: Sqlite, tableId: number, mark = live) =>
  db
    .all(
      `SELECT id, name, label, field_type AS fieldType FROM ${fields} WHERE table_id = ? AND deleted = ? ORDER BY id`,
      [tableId, mark],
    )
    .map((row) => fieldMetadata.parse(row));

const tableRows = (db: Sqlite, where: string, params: number[]): TableMetadata[] =>
  db
    .all(`SELECT id, name, label FROM ${tables} WHERE ${where} ORDER BY id`, params)
    .map((row) => tableMetadata.parse({ ...row, fields: fieldsOf(db, Number(row["id"])) }));

export const listTables = (db: Sqlite) => tableRows(db, "deleted = ?", [live]);

export const listDeletedTables = (db: Sqlite) => tableRows(db, "deleted = ?", [deleted]);

export const deletedFieldsOf = (db: Sqlite, tableId: TableId) => fieldsOf(db, tableId, deleted);

export const isTableNameTaken = (db: Sqlite, name: Name) =>
  db.all(`SELECT 1 FROM ${tables} WHERE name = ? AND deleted = ?`, [name, live]).length > 0;

export const findTable = (db: Sqlite, tableId: TableId): TableMetadata => {
  const [table] = tableRows(db, "id = ? AND deleted = ?", [tableId, live]);
  if (table === undefined) throw new UnknownIdError("table", tableId);
  return table;
};

export const findField = (
  db: Sqlite,
  fieldId: FieldId,
): { table: TableMetadata; field: FieldMetadata } => {
  const [row] = db.all(`SELECT table_id FROM ${fields} WHERE id = ?`, [fieldId]);
  const [table] =
    row === undefined
      ? []
      : tableRows(db, "id = ? AND deleted = ?", [Number(row["table_id"]), live]);
  const field = table?.fields.find(({ id }) => id === fieldId);
  if (table === undefined || field === undefined) throw new UnknownIdError("field", fieldId);
  return { table, field };
};

export const markTableDeleted = (db: Sqlite, tableId: TableId) =>
  db.run(`UPDATE ${tables} SET deleted = ? WHERE id = ?`, [deleted, tableId]);

export const markFieldDeleted = (db: Sqlite, fieldId: FieldId) =>
  db.run(`UPDATE ${fields} SET deleted = ? WHERE id = ?`, [deleted, fieldId]);

export const deletedTableName = (tableId: TableId) => `_table_${tableId}` as const;

export const deletedColumnName = (fieldId: FieldId) => `_field_${fieldId}` as const;
