import {
  type Applied,
  type ApplyOptions,
  createRecord,
  type CreateRecordInput,
  type CreateRecordResult,
  createRecordResult,
  type FieldMetadata,
  type FieldShapes,
  type RecordBatchInput,
  type RecordBatchResult,
  type RecordId,
  type RecordOf,
  type RecordOperationInput,
  type RecordSchema,
  recordSchemaOf,
  recordValue,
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
import { isLinkField, missingTargets, readLinks } from "./links.ts";
import { findTable, liveTable } from "./metadata.ts";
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

const writeSchemaOf = (field: FieldMetadata) =>
  isLinkField(field) ? recordValue.link : codecs[field.fieldType].encode.nullable();

const recordOperationOf = ({ fields }: TableMetadata) => {
  const values = z
    .strictObject(Object.fromEntries(fields.map((f) => [f.name, writeSchemaOf(f)])))
    .partial();
  return z.discriminatedUnion("type", [
    createRecord.extend({ values }),
    updateRecord.extend({ values }),
  ]);
};

type TableRecordOperation = z.output<ReturnType<typeof recordOperationOf>>;

const writtenValues = (
  table: TableMetadata,
  values: Record<string, SqlValue | readonly RecordId[] | undefined>,
): StoredValues =>
  table.fields.flatMap(({ id, name }) => {
    const value = values[name];
    return value === undefined ? [] : [[id, storedValue.parse(value)]];
  });

const requireLiveTargets = (
  db: Sqlite,
  table: TableMetadata,
  values: StoredValues,
  createdInBatch: ReadonlySet<RecordId>,
) => {
  for (const [fieldId, value] of values) {
    const field = table.fields.find(({ id }) => id === fieldId);
    if (field === undefined || !isLinkField(field) || !Array.isArray(value)) continue;
    const missing = missingTargets(db, liveTable(db, field.targetTableId), value);
    const ownTable = field.targetTableId === table.id;
    const index = value.findIndex((id) => missing.has(id) || (ownTable && createdInBatch.has(id)));
    const unknown = value[index];
    if (unknown !== undefined) {
      throw new UnknownIdError("record", unknown, ["values", field.name, index]);
    }
  }
};

const linkValuesOf = (db: Sqlite, table: TableMetadata, record: RecordId) =>
  Object.fromEntries(
    table.fields.filter(isLinkField).map(({ id, name }) => [name, readLinks(db, id, record)]),
  );

const fieldShapesOf = <F extends FieldShapes>(table: TableMetadata) =>
  table.fields as FieldShapes as F;

export const openTable = <F extends FieldShapes>(db: Sqlite, tableId: TableId<F>): Table<F> => {
  const current = () => findTable(db, tableId);
  current();

  const runRecordOperation = (
    seq: Seq,
    table: TableMetadata,
    versionsBefore: Map<RecordId, Version>,
    createdInBatch: Set<RecordId>,
    op: TableRecordOperation,
  ): Changed<CreateRecordResult | UpdateRecordResult, RecordChange> => {
    const values = writtenValues(table, op.values);
    const written = versionAt(seq);
    switch (op.type) {
      case "createRecord": {
        requireLiveTargets(db, table, values, createdInBatch);
        const recordId = insertRecord(db, table, written, values);
        createdInBatch.add(recordId);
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
        requireLiveTargets(db, table, values, createdInBatch);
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
      const createdInBatch = new Set<RecordId>();
      return changedOneOrBatch(
        applyOneOrBatch(input, recordOperationOf(table), (op) =>
          runRecordOperation(appended, table, versionsBefore, createdInBatch, op),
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
      return storedRowDecoderOf<F>(table.fields).parse({ ...row, ...linkValuesOf(db, table, id) });
    },
    recordSchema: () => recordSchemaOf(fieldShapesOf<F>(current())),
  };
};
