import {
  type Applied,
  type ApplyOptions,
  type Clock,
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
  type Timestamp,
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
import { firstGoneTarget, isLinkField, linkValuesIn, readLinks } from "./links.ts";
import { findTable, liveTable } from "./metadata.ts";
import type { Queue } from "./queue.ts";
import {
  idColumn,
  insertRecord,
  markWritten,
  replaceValues,
  updatedAtOf,
  versionAt,
  versionOf,
} from "./records.ts";
import { selectRowColumns, storedRowDecoderOf } from "./rows.ts";
import { quote, sql, type Sqlite, type SqlValue } from "./sqlite.ts";

export type Table<F extends FieldShapes = FieldShapes> = {
  apply(op: CreateRecordInput<F>, options?: ApplyOptions): Promise<Applied<CreateRecordResult>>;
  apply(op: UpdateRecordInput<F>, options?: ApplyOptions): Promise<Applied<UpdateRecordResult>>;
  apply<const Ops extends readonly [RecordOperationInput<F>, ...RecordOperationInput<F>[]]>(
    op: RecordBatchInput<F, Ops>,
    options?: ApplyOptions,
  ): Promise<Applied<RecordBatchResult<Ops>>>;
  read(recordId: RecordId): Promise<RecordOf<F>>;
  recordSchema(): Promise<RecordSchema<F>>;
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

const requireLiveTargets = async (
  db: Sqlite,
  table: TableMetadata,
  values: StoredValues,
  createdInBatch: ReadonlySet<RecordId>,
) => {
  for (const { field, value } of linkValuesIn(table.fields, values)) {
    const ownTable = field.targetTableId === table.id;
    const gone = await firstGoneTarget(
      db,
      await liveTable(db, field.targetTableId),
      value,
      (id) => ownTable && createdInBatch.has(id),
    );
    if (gone !== undefined) {
      throw new UnknownIdError("record", gone.recordId, ["values", field.name, gone.index]);
    }
  }
};

const linkValuesOf = async (db: Sqlite, table: TableMetadata, record: RecordId) =>
  Object.fromEntries(
    await Promise.all(
      table.fields
        .filter(isLinkField)
        .map(async ({ id, name }): Promise<[string, RecordId[]]> => [
          name,
          await readLinks(db, id, record),
        ]),
    ),
  );

const fieldShapesOf = <F extends FieldShapes>(table: TableMetadata) =>
  table.fields as FieldShapes as F;

export const openTable = async <F extends FieldShapes>(
  db: Sqlite,
  clock: Clock,
  queue: Queue,
  tableId: TableId<F>,
): Promise<Table<F>> => {
  const current = () => findTable(db, tableId);
  await current();

  const runRecordOperation = async (
    seq: Seq,
    at: Timestamp,
    table: TableMetadata,
    versionsBefore: Map<RecordId, Version>,
    createdInBatch: Set<RecordId>,
    op: TableRecordOperation,
  ): Promise<Changed<CreateRecordResult | UpdateRecordResult, RecordChange>> => {
    const values = writtenValues(table, op.values);
    const written = versionAt(seq);
    switch (op.type) {
      case "createRecord": {
        await requireLiveTargets(db, table, values, createdInBatch);
        const recordId = await insertRecord(db, table, written, at, values);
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
        const version = await versionOf(db, table, op.recordId);
        const before = versionsBefore.get(op.recordId) ?? version;
        const hadVersionBefore = before < written;
        if (!hadVersionBefore || op.expectedVersion !== before) {
          throw new ConflictError({ reason: "version", recordId: op.recordId, version: before });
        }
        await requireLiveTargets(db, table, values, createdInBatch);
        versionsBefore.set(op.recordId, before);
        const updatedAt = await updatedAtOf(db, table, op.recordId);
        const old = await replaceValues(db, table, op.recordId, values);
        await markWritten(db, table, op.recordId, written, at);
        return {
          result: updateRecordResult.parse({ version: written }),
          change: {
            inverse: {
              type: "writeValues",
              tableId: table.id,
              recordId: op.recordId,
              expectedVersion: written,
              version,
              updatedAt,
              values: old,
            },
          },
        };
      }
    }
  };

  function apply(
    op: CreateRecordInput<F>,
    options?: ApplyOptions,
  ): Promise<Applied<CreateRecordResult>>;
  function apply(
    op: UpdateRecordInput<F>,
    options?: ApplyOptions,
  ): Promise<Applied<UpdateRecordResult>>;
  function apply<
    const Ops extends readonly [RecordOperationInput<F>, ...RecordOperationInput<F>[]],
  >(op: RecordBatchInput<F, Ops>, options?: ApplyOptions): Promise<Applied<RecordBatchResult<Ops>>>;
  function apply(input: unknown, options?: ApplyOptions) {
    return queue.run(async () => {
      const { seq, result } = await journaled(db, clock, options, async (appended, at) => {
        const table = await current();
        const versionsBefore = new Map<RecordId, Version>();
        const createdInBatch = new Set<RecordId>();
        return changedOneOrBatch(
          await applyOneOrBatch(input, recordOperationOf(table), (op) =>
            runRecordOperation(appended, at, table, versionsBefore, createdInBatch, op),
          ),
        );
      });
      return { seq, result };
    });
  }

  return {
    apply,
    read: (id) =>
      queue.run(async () => {
        const table = await current();
        const [row] = await db.all(
          sql`SELECT ${selectRowColumns(table.fields)} FROM ${quote(table.name)} WHERE ${idColumn} = ?`,
          [id],
        );
        if (row === undefined) throw new UnknownIdError("record", id);
        return storedRowDecoderOf<F>(table.fields).parse({
          ...row,
          ...(await linkValuesOf(db, table, id)),
        });
      }),
    recordSchema: () => queue.run(async () => recordSchemaOf(fieldShapesOf<F>(await current()))),
  };
};
