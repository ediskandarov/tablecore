import {
  createRecord,
  type CreateRecordInput,
  type CreateRecordResult,
  createRecordResult,
  type FieldShapes,
  type RecordBatchInput,
  type RecordBatchResult,
  type RecordId,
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
} from "@tablecore/schema";
import { z } from "zod";

import { type Action, type StoredValues, touchesOf } from "./actions.ts";
import { applyOneOrBatch } from "./batch.ts";
import { codecs } from "./codecs.ts";
import { UnknownIdError } from "./errors.ts";
import { type Applied, type Changed, changedOneOrBatch, journaled } from "./journal.ts";
import { findTable } from "./metadata.ts";
import { assertRecordExists, insertRecord, readValues, writeValues } from "./records.ts";
import { selectRowColumns, storedRowDecoderOf } from "./rows.ts";
import { quote, type Sqlite, type SqlValue } from "./sqlite.ts";

export type Table<F extends FieldShapes = FieldShapes> = {
  apply(op: CreateRecordInput<F>): Applied<CreateRecordResult>;
  apply(op: UpdateRecordInput<F>): Applied<UpdateRecordResult>;
  apply<const Ops extends readonly [RecordOperationInput<F>, ...RecordOperationInput<F>[]]>(
    op: RecordBatchInput<F, Ops>,
  ): Applied<RecordBatchResult<Ops>>;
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

const writtenValues = (
  table: TableMetadata,
  values: Record<string, SqlValue | undefined>,
): StoredValues =>
  table.fields.flatMap(({ id, name }) => {
    const value = values[name];
    return value === undefined
      ? []
      : [[id, z.union([z.string(), z.number(), z.null()]).parse(value)]];
  });

const idColumn = quote("id");

const fieldShapesOf = <F extends FieldShapes>(table: TableMetadata) =>
  table.fields as FieldShapes as F;

export const openTable = <F extends FieldShapes>(db: Sqlite, tableId: TableId<F>): Table<F> => {
  const current = () => findTable(db, tableId);
  current();

  const runRecordOperation = (
    table: TableMetadata,
    op: TableRecordOperation,
  ): Changed<CreateRecordResult | UpdateRecordResult> => {
    const values = writtenValues(table, op.values);
    switch (op.type) {
      case "createRecord": {
        const recordId = insertRecord(db, table, values);
        return {
          result: createRecordResult.parse({ recordId }),
          change: {
            inverse: { type: "deleteRecord", tableId: table.id, recordId },
            touches: [{ kind: "record", tableId: table.id, recordId }],
          },
        };
      }
      case "updateRecord": {
        assertRecordExists(db, table, op.recordId);
        const inverse: Action = {
          type: "writeValues",
          tableId: table.id,
          recordId: op.recordId,
          values: readValues(
            db,
            table,
            op.recordId,
            values.map(([fieldId]) => fieldId),
          ),
        };
        writeValues(db, table, op.recordId, values);
        return {
          result: updateRecordResult.parse({}),
          change: {
            inverse,
            touches: touchesOf({ ...inverse, values }),
          },
        };
      }
    }
  };

  function apply(op: CreateRecordInput<F>): Applied<CreateRecordResult>;
  function apply(op: UpdateRecordInput<F>): Applied<UpdateRecordResult>;
  function apply<
    const Ops extends readonly [RecordOperationInput<F>, ...RecordOperationInput<F>[]],
  >(op: RecordBatchInput<F, Ops>): Applied<RecordBatchResult<Ops>>;
  function apply(input: unknown) {
    return journaled(db, () => {
      const table = current();
      return changedOneOrBatch(
        applyOneOrBatch(input, recordOperationOf(table), (op) => runRecordOperation(table, op)),
      );
    });
  }

  return {
    apply,
    read: (id) => {
      const table = current();
      const [row] = db.all(
        `SELECT ${selectRowColumns(table.fields)} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
        [id],
      );
      if (row === undefined) throw new UnknownIdError("record", id);
      return storedRowDecoderOf<F>(table.fields).parse(row);
    },
    recordSchema: () => recordSchemaOf(fieldShapesOf<F>(current())),
  };
};
