import {
  type FieldInput,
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
