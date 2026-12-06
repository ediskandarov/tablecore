import { type FieldMetadata, type RecordId, recordId, type TableMetadata } from "@tablecore/schema";
import { z } from "zod";

import type { StoredValues } from "./actions.ts";
import { placeholderOf } from "./codecs.ts";
import { UnknownIdError } from "./errors.ts";
import type { FieldColumn } from "./metadata.ts";
import { quote, type Sqlite } from "./sqlite.ts";

const idColumn = quote("id");

const storedValue = z.union([z.string(), z.number(), z.null()]);

export const assertRecordExists = (db: Sqlite, table: TableMetadata, recordId: RecordId) => {
  const [row] = db.all(`SELECT 1 FROM ${quote(table.name)} WHERE ${idColumn} = ?`, [recordId]);
  if (row === undefined) throw new UnknownIdError("record", recordId);
};

const fieldOf = (table: TableMetadata, fieldId: number): FieldMetadata => {
  const field = table.fields.find(({ id }) => id === fieldId);
  if (field === undefined) throw new UnknownIdError("field", fieldId);
  return field;
};

export const readValues = (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  fieldIds: readonly number[],
): StoredValues => {
  const fields = fieldIds.map((fieldId) => fieldOf(table, fieldId));
  if (fields.length === 0) return [];
  const [row] = db.all(
    `SELECT ${fields.map(({ name }) => quote(name)).join(", ")} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
    [recordId],
  );
  if (row === undefined) throw new UnknownIdError("record", recordId);
  return fields.map((field) => [field.id, storedValue.parse(row[field.name])]);
};

export const writeValues = (
  db: Sqlite,
  table: TableMetadata,
  recordId: RecordId,
  values: StoredValues,
) => {
  if (values.length === 0) return;
  const assignments = values.map(([fieldId]) => {
    const field = fieldOf(table, fieldId);
    return `${quote(field.name)} = ${placeholderOf(field.fieldType)}`;
  });
  db.run(`UPDATE ${quote(table.name)} SET ${assignments.join(", ")} WHERE ${idColumn} = ?`, [
    ...values.map(([, value]) => value),
    recordId,
  ]);
};

export const insertRecord = (db: Sqlite, table: TableMetadata, values: StoredValues) => {
  const fields = values.map(([fieldId]) => fieldOf(table, fieldId));
  const sql =
    fields.length === 0
      ? `INSERT INTO ${quote(table.name)} DEFAULT VALUES`
      : `INSERT INTO ${quote(table.name)} (${fields.map(({ name }) => quote(name)).join(", ")}) VALUES (${fields.map(({ fieldType }) => placeholderOf(fieldType)).join(", ")})`;
  return recordId.parse(
    db.run(
      sql,
      values.map(([, value]) => value),
    ).lastInsertRowid,
  );
};

export const deleteRow = (
  db: Sqlite,
  table: TableMetadata,
  columns: readonly FieldColumn[],
  recordId: RecordId,
): StoredValues => {
  const [row] = db.all(
    `SELECT ${[idColumn, ...columns.map(({ column }) => quote(column))].join(", ")} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
    [recordId],
  );
  if (row === undefined) throw new UnknownIdError("record", recordId);
  db.run(`DELETE FROM ${quote(table.name)} WHERE ${idColumn} = ?`, [recordId]);
  return columns.map(({ field, column }) => [field.id, storedValue.parse(row[column])]);
};

export const insertRow = (
  db: Sqlite,
  table: TableMetadata,
  columns: readonly FieldColumn[],
  recordId: RecordId,
  values: StoredValues,
) => {
  const written = values.flatMap(([fieldId, value]) => {
    const found = columns.find(({ field }) => field.id === fieldId);
    return found === undefined ? [] : [{ ...found, value }];
  });
  const names = [idColumn, ...written.map(({ column }) => quote(column))];
  const placeholders = ["?", ...written.map(({ field }) => placeholderOf(field.fieldType))];
  db.run(
    `INSERT INTO ${quote(table.name)} (${names.join(", ")}) VALUES (${placeholders.join(", ")})`,
    [recordId, ...written.map(({ value }) => value)],
  );
};
