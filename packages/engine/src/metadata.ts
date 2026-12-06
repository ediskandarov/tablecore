import {
  type FieldId,
  type FieldInput,
  type FieldMetadata,
  fieldMetadata,
  type Name,
  type TableId,
  tableId,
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
      label TEXT NOT NULL
    )`,
  );
  db.run(
    `CREATE TABLE IF NOT EXISTS ${fields} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      table_id INTEGER NOT NULL REFERENCES ${tables} (id),
      name TEXT NOT NULL,
      label TEXT NOT NULL,
      field_type TEXT NOT NULL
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

const fieldsOf = (db: Sqlite, tableId: number) =>
  db
    .all(
      `SELECT id, name, label, field_type AS fieldType FROM ${fields} WHERE table_id = ? ORDER BY id`,
      [tableId],
    )
    .map((row) => fieldMetadata.parse(row));

const tableRows = (db: Sqlite, where: string, params: number[]): TableMetadata[] =>
  db
    .all(`SELECT id, name, label FROM ${tables} ${where} ORDER BY id`, params)
    .map((row) => tableMetadata.parse({ ...row, fields: fieldsOf(db, Number(row["id"])) }));

export const listTables = (db: Sqlite) => tableRows(db, "", []);

export const isTableNameTaken = (db: Sqlite, name: Name) =>
  db.all(`SELECT 1 FROM ${tables} WHERE name = ?`, [name]).length > 0;

export const findTable = (db: Sqlite, tableId: TableId): TableMetadata => {
  const [table] = tableRows(db, "WHERE id = ?", [tableId]);
  if (table === undefined) throw new UnknownIdError("table", tableId);
  return table;
};

export const findField = (
  db: Sqlite,
  fieldId: FieldId,
): { table: TableMetadata; field: FieldMetadata } => {
  const [row] = db.all(`SELECT table_id AS tableId FROM ${fields} WHERE id = ?`, [fieldId]);
  if (row === undefined) throw new UnknownIdError("field", fieldId);
  const table = findTable(db, tableId.parse(row["tableId"]));
  const field = table.fields.find(({ id }) => id === fieldId);
  if (field === undefined) throw new UnknownIdError("field", fieldId);
  return { table, field };
};
