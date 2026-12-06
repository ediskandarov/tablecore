import {
  type BatchInput,
  batchOf,
  createRecord,
  type CreateRecordInput,
  type CreateRecordResult,
  createRecordResult,
  type FieldShapes,
  type RecordId,
  recordId,
  type RecordOf,
  type RecordOperationInput,
  type RecordResultOf,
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

import { codecs, placeholderOf } from "./codecs.ts";
import { eachAt, UnknownIdError } from "./errors.ts";
import { findTable } from "./metadata.ts";
import { quote, type Sqlite, type SqlValue } from "./sqlite.ts";

export type Table<F extends FieldShapes = FieldShapes> = {
  apply(op: CreateRecordInput<F>): { result: CreateRecordResult };
  apply(op: UpdateRecordInput<F>): { result: UpdateRecordResult };
  apply<const Ops extends readonly RecordOperationInput<F>[]>(
    op: BatchInput<Ops>,
  ): { result: { -readonly [K in keyof Ops]: RecordResultOf<Ops[K]> } };
  read(recordId: RecordId): RecordOf<F>;
  recordSchema(): RecordSchema<F>;
};

const recordOperationOf = ({ fields }: TableMetadata) => {
  const values = z
    .strictObject(
      Object.fromEntries(fields.map((f) => [f.name, codecs[f.fieldType].encode.nullable()])),
    )
    .partial();
  const operation = z.discriminatedUnion("type", [
    createRecord.extend({ values }),
    updateRecord.extend({ values }),
  ]);
  return {
    operation,
    request: z.discriminatedUnion("type", [...operation.options, batchOf(z.unknown())]),
  };
};

type SingleRecordOperation = z.output<ReturnType<typeof recordOperationOf>["operation"]>;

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

  const runRecord = (table: TableMetadata, op: SingleRecordOperation) => {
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
  function apply<const Ops extends readonly RecordOperationInput<F>[]>(
    op: BatchInput<Ops>,
  ): { result: { -readonly [K in keyof Ops]: RecordResultOf<Ops[K]> } };
  function apply(input: unknown) {
    return db.transaction(() => {
      const table = current();
      const { operation, request } = recordOperationOf(table);
      const parsed = request.parse(input);
      return {
        result:
          parsed.type === "batch"
            ? eachAt(parsed.operations, (op) => runRecord(table, operation.parse(op)))
            : runRecord(table, parsed),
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
