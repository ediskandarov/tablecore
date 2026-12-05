import { type FieldType, fieldType, id } from "@tablecore/schema";
import { z } from "zod";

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

const tableRow = z.object({ id, name: z.string(), label: z.string() });

const fieldRow = z
  .object({ id, name: z.string(), label: z.string(), field_type: fieldType })
  .transform(({ field_type, ...field }): FieldMetadata => ({ ...field, fieldType: field_type }));

const fieldsOf = (db: Sqlite, tableId: number) =>
  db
    .all(`SELECT id, name, label, field_type FROM ${fields} WHERE table_id = ? ORDER BY id`, [
      tableId,
    ])
    .map((row) => fieldRow.parse(row));

const toTable = (db: Sqlite, row: SqlRow): TableMetadata => {
  const table = tableRow.parse(row);
  return { ...table, fields: fieldsOf(db, table.id) };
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
