import { createRecord, fieldValue, id, updateRecord, type Value } from "@tablecore/schema";
import { z } from "zod";

import { codecs, placeholderOf } from "./codecs.ts";
import { UnknownIdError } from "./errors.ts";
import { findTable, type TableMetadata } from "./metadata.ts";
import { quote, type Sqlite, type SqlValue } from "./sqlite.ts";

type RecordResult = {
  createRecord: { recordId: number };
  updateRecord: Record<string, never>;
};

type RecordOperationType = keyof RecordResult;

export type Table = {
  apply<T extends RecordOperationType>(op: { type: T }): { result: RecordResult[T] };
  apply(op: unknown): { result: RecordResult[RecordOperationType] };
  read(recordId: number): { id: number; [name: string]: Value | null };
  recordSchema(): z.ZodObject;
};

const recordSchemaOf = ({ fields }: TableMetadata) =>
  z.strictObject({
    id,
    ...Object.fromEntries(fields.map((f) => [f.name, fieldValue[f.fieldType].nullable()])),
  });

const recordOperationOf = ({ fields }: TableMetadata) => {
  const values = z
    .strictObject(
      Object.fromEntries(fields.map((f) => [f.name, codecs[f.fieldType].encode.nullable()])),
    )
    .partial();
  return z.discriminatedUnion("type", [
    createRecord.extend({ values }),
    updateRecord.extend({ values }),
  ]);
};

const writtenFields = (table: TableMetadata, values: Record<string, SqlValue | undefined>) =>
  table.fields.flatMap(({ name, fieldType }) => {
    const value = values[name];
    return value === undefined
      ? []
      : [{ column: quote(name), placeholder: placeholderOf(fieldType), value }];
  });

export const openTable = (db: Sqlite, tableId: number): Table => {
  const table = findTable(db, tableId);
  const recordSchema = recordSchemaOf(table);
  const recordOperation = recordOperationOf(table);
  const sqlTable = quote(table.name);
  const idColumn = quote("id");

  const assertRecordExists = (recordId: number) => {
    const [row] = db.all(`SELECT 1 FROM ${sqlTable} WHERE ${idColumn} = ?`, [recordId]);
    if (row === undefined) throw new UnknownIdError("record", recordId);
  };

  function apply<T extends RecordOperationType>(op: { type: T }): { result: RecordResult[T] };
  function apply(op: unknown): { result: RecordResult[RecordOperationType] };
  function apply(input: unknown): { result: RecordResult[RecordOperationType] } {
    const op = recordOperation.parse(input);
    const written = writtenFields(table, op.values);
    const params = written.map(({ value }) => value);
    return db.transaction(() => {
      switch (op.type) {
        case "createRecord": {
          const columns = written.map(({ column }) => column).join(", ");
          const placeholders = written.map(({ placeholder }) => placeholder).join(", ");
          const sql =
            written.length === 0
              ? `INSERT INTO ${sqlTable} DEFAULT VALUES`
              : `INSERT INTO ${sqlTable} (${columns}) VALUES (${placeholders})`;
          return { result: { recordId: db.run(sql, params).lastInsertRowid } };
        }
        case "updateRecord": {
          assertRecordExists(op.recordId);
          if (written.length > 0) {
            const assignments = written
              .map(({ column, placeholder }) => `${column} = ${placeholder}`)
              .join(", ");
            db.run(`UPDATE ${sqlTable} SET ${assignments} WHERE ${idColumn} = ?`, [
              ...params,
              op.recordId,
            ]);
          }
          return { result: {} };
        }
      }
    });
  }

  return {
    apply,
    read: (recordId) => {
      const columns = [idColumn, ...table.fields.map((f) => quote(f.name))].join(", ");
      const [row] = db.all(`SELECT ${columns} FROM ${sqlTable} WHERE ${idColumn} = ?`, [recordId]);
      if (row === undefined) throw new UnknownIdError("record", recordId);
      const decoded = Object.fromEntries(
        table.fields.map((f) => {
          const stored = row[f.name] ?? null;
          return [f.name, stored === null ? null : codecs[f.fieldType].decode(stored)];
        }),
      );
      return recordSchema.parse({ id: row["id"], ...decoded });
    },
    recordSchema: () => recordSchema,
  };
};
