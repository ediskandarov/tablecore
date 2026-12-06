import {
  type Applied,
  type ApplyOptions,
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
  type Seq,
  type TableId,
  type TableMetadata,
  updateRecord,
  type UpdateRecordInput,
  type UpdateRecordResult,
  updateRecordResult,
  type Version,
} from "@tablecore/schema";
import { z } from "zod";

import { type Changed, type RecordChange, storedValue, type StoredValues } from "./actions.ts";
import { applyOneOrBatch } from "./batch.ts";
import { codecs } from "./codecs.ts";
import { ConflictError, UnknownIdError } from "./errors.ts";
import { changedOneOrBatch, journaled } from "./journal.ts";
import { findTable } from "./metadata.ts";
import {
  idColumn,
  insertRecord,
  replaceValues,
  setVersion,
  versionAt,
  versionOf,
} from "./records.ts";
import { selectRowColumns, storedRowDecoderOf } from "./rows.ts";
import { quote, sql, type Sqlite, type SqlValue } from "./sqlite.ts";

export type Table<F extends FieldShapes = FieldShapes> = {
  apply(op: CreateRecordInput<F>, options?: ApplyOptions): Applied<CreateRecordResult>;
  apply(op: UpdateRecordInput<F>, options?: ApplyOptions): Applied<UpdateRecordResult>;
  apply<const Ops extends readonly [RecordOperationInput<F>, ...RecordOperationInput<F>[]]>(
    op: RecordBatchInput<F, Ops>,
    options?: ApplyOptions,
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
    return value === undefined ? [] : [[id, storedValue.parse(value)]];
  });

const fieldShapesOf = <F extends FieldShapes>(table: TableMetadata) =>
  table.fields as FieldShapes as F;

export const openTable = <F extends FieldShapes>(db: Sqlite, tableId: TableId<F>): Table<F> => {
  const current = () => findTable(db, tableId);
  current();

  const runRecordOperation = (
    seq: Seq,
    table: TableMetadata,
    versionsBefore: Map<RecordId, Version>,
    op: TableRecordOperation,
  ): Changed<CreateRecordResult | UpdateRecordResult, RecordChange> => {
    const values = writtenValues(table, op.values);
    const written = versionAt(seq);
    switch (op.type) {
      case "createRecord": {
        const recordId = insertRecord(db, table, written, values);
        return {
          result: createRecordResult.parse({ recordId, version: written }),
          change: {
            inverse: {
              type: "deleteRecord",
              tableId: table.id,
              recordId,
              expectedVersion: written,
            },
          },
        };
      }
      case "updateRecord": {
        const version = versionOf(db, table, op.recordId);
        const before = versionsBefore.get(op.recordId) ?? version;
        const hadVersionBefore = before < written;
        if (!hadVersionBefore || op.expectedVersion !== before) {
          throw new ConflictError({ reason: "version", recordId: op.recordId, version: before });
        }
        versionsBefore.set(op.recordId, before);
        const old = replaceValues(db, table, op.recordId, values);
        setVersion(db, table, op.recordId, written);
        return {
          result: updateRecordResult.parse({ version: written }),
          change: {
            inverse: {
              type: "writeValues",
              tableId: table.id,
              recordId: op.recordId,
              expectedVersion: written,
              version,
              values: old,
            },
          },
        };
      }
    }
  };

  function apply(op: CreateRecordInput<F>, options?: ApplyOptions): Applied<CreateRecordResult>;
  function apply(op: UpdateRecordInput<F>, options?: ApplyOptions): Applied<UpdateRecordResult>;
  function apply<
    const Ops extends readonly [RecordOperationInput<F>, ...RecordOperationInput<F>[]],
  >(op: RecordBatchInput<F, Ops>, options?: ApplyOptions): Applied<RecordBatchResult<Ops>>;
  function apply(input: unknown, options?: ApplyOptions) {
    const { seq, result } = journaled(db, options, (appended) => {
      const table = current();
      const versionsBefore = new Map<RecordId, Version>();
      return changedOneOrBatch(
        applyOneOrBatch(input, recordOperationOf(table), (op) =>
          runRecordOperation(appended, table, versionsBefore, op),
        ),
      );
    });
    return { seq, result };
  }

  return {
    apply,
    read: (id) => {
      const table = current();
      const [row] = db.all(
        sql`SELECT ${selectRowColumns(table.fields)} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
        [id],
      );
      if (row === undefined) throw new UnknownIdError("record", id);
      return storedRowDecoderOf<F>(table.fields).parse(row);
    },
    recordSchema: () => recordSchemaOf(fieldShapesOf<F>(current())),
  };
};
