import {
  createRecord,
  type CreateRecordInput,
  type CreateRecordResult,
  createRecordResult,
  type FieldShapes,
  type RecordBatchInput,
  type RecordBatchResult,
  type RecordId,
  recordId,
  type RecordOf,
  type RecordOperationInput,
  type RecordSchema,
  recordSchemaOf,
  type TableId,
  type TableMetadata,
  updateRecord,
  type UpdateRecordInput,
  type UpdateRecordResult,
  updateRecordResult,
  valuesSchemaOf,
} from "@tablecore/schema";
import { z } from "zod";

import { applyOneOrBatch } from "./batch.ts";
import { codecs, placeholderOf } from "./codecs.ts";
import { UnknownIdError } from "./errors.ts";
import { findTable } from "./metadata.ts";
import { quote, type Sqlite, type SqlValue } from "./sqlite.ts";

export type Table<F extends FieldShapes = FieldShapes> = {
  apply(op: CreateRecordInput<F>): { result: CreateRecordResult };
  apply(op: UpdateRecordInput<F>): { result: UpdateRecordResult };
  apply<const Ops extends readonly [RecordOperationInput<F>, ...RecordOperationInput<F>[]]>(
    op: RecordBatchInput<F, Ops>,
  ): { result: RecordBatchResult<Ops> };
  read(recordId: RecordId): RecordOf<F>;
  recordSchema(): RecordSchema<F>;
};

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

type TableRecordOperation = z.output<ReturnType<typeof recordOperationOf>>;

const writtenFields = (table: TableMetadata, values: Record<string, SqlValue | undefined>) =>
  table.fields.flatMap(({ name, fieldType }) => {
    const value = values[name];
    return value === undefined
      ? []
      : [{ column: quote(name), placeholder: placeholderOf(fieldType), value }];
  });

const idColumn = quote("id");

const fieldShapesOf = <F extends FieldShapes>(table: TableMetadata) =>
  table.fields as FieldShapes as F;

export const openTable = <F extends FieldShapes>(db: Sqlite, tableId: TableId<F>): Table<F> => {
  const current = () => findTable(db, tableId);
  current();

  const assertRecordExists = (sqlTable: string, recordId: number) => {
    const [row] = db.all(`SELECT 1 FROM ${sqlTable} WHERE ${idColumn} = ?`, [recordId]);
    if (row === undefined) throw new UnknownIdError("record", recordId);
  };

  const runRecordOperation = (table: TableMetadata, op: TableRecordOperation) => {
    const sqlTable = quote(table.name);
    const written = writtenFields(table, op.values);
    const params = written.map(({ value }) => value);
    switch (op.type) {
      case "createRecord": {
        const columns = written.map(({ column }) => column).join(", ");
        const placeholders = written.map(({ placeholder }) => placeholder).join(", ");
        const sql =
          written.length === 0
            ? `INSERT INTO ${sqlTable} DEFAULT VALUES`
            : `INSERT INTO ${sqlTable} (${columns}) VALUES (${placeholders})`;
        const recordId = db.run(sql, params).lastInsertRowid;
        return createRecordResult.parse({ recordId });
      }
      case "updateRecord": {
        assertRecordExists(sqlTable, op.recordId);
        if (written.length > 0) {
          const assignments = written
            .map(({ column, placeholder }) => `${column} = ${placeholder}`)
            .join(", ");
          db.run(`UPDATE ${sqlTable} SET ${assignments} WHERE ${idColumn} = ?`, [
            ...params,
            op.recordId,
          ]);
        }
        return updateRecordResult.parse({});
      }
    }
  };

  function apply(op: CreateRecordInput<F>): { result: CreateRecordResult };
  function apply(op: UpdateRecordInput<F>): { result: UpdateRecordResult };
  function apply<
    const Ops extends readonly [RecordOperationInput<F>, ...RecordOperationInput<F>[]],
  >(op: RecordBatchInput<F, Ops>): { result: RecordBatchResult<Ops> };
  function apply(input: unknown) {
    return db.transaction(() => {
      const table = current();
      return {
        result: applyOneOrBatch(input, recordOperationOf(table), (op) =>
          runRecordOperation(table, op),
        ),
      };
    });
  }

  return {
    apply,
    read: (id) => {
      const table = current();
      const columns = [idColumn, ...table.fields.map((f) => quote(f.name))].join(", ");
      const [row] = db.all(`SELECT ${columns} FROM ${quote(table.name)} WHERE ${idColumn} = ?`, [
        id,
      ]);
      if (row === undefined) throw new UnknownIdError("record", id);
      const decoded = Object.fromEntries(
        table.fields.map((f) => {
          const stored = row[f.name] ?? null;
          return [f.name, stored === null ? null : codecs[f.fieldType].decode.parse(stored)];
        }),
      );
      return {
        id: recordId.parse(row["id"]),
        ...valuesSchemaOf(fieldShapesOf<F>(table)).parse(decoded),
      };
    },
    recordSchema: () => recordSchemaOf(fieldShapesOf<F>(current())),
  };
};
