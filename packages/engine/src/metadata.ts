import { type FieldType, fieldType } from "@tablecore/schema";

import { UnknownIdError } from "./errors.ts";
import { quote, type Sqlite, type SqlRow } from "./sqlite.ts";

const tables = quote("_tables");
const fields = quote("_fields");

export type FieldMetadata = { id: number; name: string; label: string; fieldType: FieldType };

export type TableMetadata = { id: number; name: string; label: string; fields: FieldMetadata[] };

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

export const insertTable = (db: Sqlite, name: string, label: string) =>
  db.run(`INSERT INTO ${tables} (name, label) VALUES (?, ?)`, [name, label]).lastInsertRowid;

export const insertField = (
  db: Sqlite,
  tableId: number,
  field: { name: string; label: string; fieldType: FieldType },
) =>
  db.run(`INSERT INTO ${fields} (table_id, name, label, field_type) VALUES (?, ?, ?, ?)`, [
    tableId,
    field.name,
    field.label,
    field.fieldType,
  ]).lastInsertRowid;

const fieldsOf = (db: Sqlite, tableId: number): FieldMetadata[] =>
  db
    .all(`SELECT id, name, label, field_type FROM ${fields} WHERE table_id = ? ORDER BY id`, [
      tableId,
    ])
    .map((row) => ({
      id: Number(row["id"]),
      name: String(row["name"]),
      label: String(row["label"]),
      fieldType: fieldType.parse(row["field_type"]),
    }));

const toTable = (db: Sqlite, row: SqlRow): TableMetadata => {
  const id = Number(row["id"]);
  return { id, name: String(row["name"]), label: String(row["label"]), fields: fieldsOf(db, id) };
};

export const listTables = (db: Sqlite): TableMetadata[] =>
  db.all(`SELECT id, name, label FROM ${tables} ORDER BY id`).map((row) => toTable(db, row));

export const isTableNameTaken = (db: Sqlite, name: string) =>
  db.all(`SELECT 1 FROM ${tables} WHERE name = ?`, [name]).length > 0;

export const findTable = (db: Sqlite, tableId: number): TableMetadata => {
  const [row] = db.all(`SELECT id, name, label FROM ${tables} WHERE id = ?`, [tableId]);
  if (row === undefined) throw new UnknownIdError("table", tableId);
  return toTable(db, row);
};
