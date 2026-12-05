import { createRecord, fieldValue, updateRecord, type Value } from "@tablecore/schema";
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
  read(recordId: number): { id: number; [name: string]: Value | number };
  recordSchema(): z.ZodObject;
};

const recordSchemaOf = ({ fields }: TableMetadata) =>
  z.strictObject({
    id: z.int().positive(),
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
    return value === undefined ? [] : [{ name, value, placeholder: placeholderOf(fieldType) }];
  });

export const openTable = (db: Sqlite, tableId: number): Table => {
  findTable(db, tableId);

  const selectRecord = (table: TableMetadata, recordId: number) => {
    const columns = ["id", ...table.fields.map((f) => f.name)].map(quote).join(", ");
    const [row] = db.all(`SELECT ${columns} FROM ${quote(table.name)} WHERE ${quote("id")} = ?`, [
      recordId,
    ]);
    if (row === undefined) throw new UnknownIdError("record", recordId);
    return row;
  };

  function apply<T extends RecordOperationType>(op: { type: T }): { result: RecordResult[T] };
  function apply(op: unknown): { result: RecordResult[RecordOperationType] };
  function apply(input: unknown): { result: RecordResult[RecordOperationType] } {
    const table = findTable(db, tableId);
    const op = recordOperationOf(table).parse(input);
    const entries = writtenFields(table, op.values);
    const columns = entries.map(({ name }) => quote(name));
    const placeholders = entries.map(({ placeholder }) => placeholder);
    const params = entries.map(({ value }) => value);
    return db.transaction(() => {
      switch (op.type) {
        case "createRecord": {
          const sql =
            entries.length === 0
              ? `INSERT INTO ${quote(table.name)} DEFAULT VALUES`
              : `INSERT INTO ${quote(table.name)} (${columns.join(", ")}) VALUES (${placeholders.join(", ")})`;
          return { result: { recordId: db.run(sql, params).lastInsertRowid } };
        }
        case "updateRecord": {
          selectRecord(table, op.recordId);
          if (entries.length > 0) {
            const assignments = columns
              .map((column, index) => `${column} = ${placeholders[index]}`)
              .join(", ");
            db.run(`UPDATE ${quote(table.name)} SET ${assignments} WHERE ${quote("id")} = ?`, [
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
      const table = findTable(db, tableId);
      const row = selectRecord(table, recordId);
      const decoded = Object.fromEntries(
        table.fields.map((f) => {
          const stored = row[f.name] ?? null;
          return [f.name, stored === null ? null : codecs[f.fieldType].decode(stored)];
        }),
      );
      return recordSchemaOf(table).parse({ id: row["id"], ...decoded });
    },
    recordSchema: () => recordSchemaOf(findTable(db, tableId)),
  };
};
