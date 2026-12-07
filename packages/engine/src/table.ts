import {
  type Applied,
  type ApplyOptions,
  type Clock,
  createRecord,
  type CreateRecordInput,
  type CreateRecordResult,
  createRecordResult,
  deleteRecord,
  type DeleteRecordInput,
  type DeleteRecordResult,
  deleteRecordResult,
  type FieldMetadata,
  type FieldShapes,
  type QueryInput,
  type QueryResult,
  type RecordBatchInput,
  type RecordBatchResult,
  type RecordId,
  recordId,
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
import { linkedConflict } from "./linkConflicts.ts";
import { firstGoneTarget, isLinkField, linkValuesIn, linkValuesOf } from "./links.ts";
import { findTable, liveTable } from "./metadata.ts";
import { runQuery } from "./queries.ts";
import type { Queue } from "./queue.ts";
import {
  deleteRow,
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
  apply(op: DeleteRecordInput, options?: ApplyOptions): Promise<Applied<DeleteRecordResult>>;
  apply<const Ops extends readonly [RecordOperationInput<F>, ...RecordOperationInput<F>[]]>(
    op: RecordBatchInput<F, Ops>,
    options?: ApplyOptions,
  ): Promise<Applied<RecordBatchResult<Ops>>>;
  read(recordId: RecordId): Promise<RecordOf<F>>;
  query(query: QueryInput<F>): Promise<QueryResult<F>>;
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
    deleteRecord,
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

const deletion = z.object({ type: z.literal("deleteRecord"), recordId });

const deletedIn = (input: unknown): ReadonlySet<RecordId> =>
  new Set(
    z
      .object({ operations: z.array(z.unknown()) })
      .safeParse(input)
      .data?.operations.flatMap((op) => {
        const parsed = deletion.safeParse(op);
        return parsed.success ? [parsed.data.recordId] : [];
      }),
  );

type Batched = {
  seq: Seq;
  at: Timestamp;
  table: TableMetadata;
  versionsBefore: Map<RecordId, Version>;
  createdInBatch: Set<RecordId>;
  deletedInBatch: ReadonlySet<RecordId>;
};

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

  const requireVersionBefore = async (
    { seq, table, versionsBefore }: Batched,
    { recordId, expectedVersion }: { recordId: RecordId; expectedVersion: Version },
  ) => {
    const version = await versionOf(db, table, recordId);
    const before = versionsBefore.get(recordId) ?? version;
    const hadVersionBefore = before < versionAt(seq);
    if (!hadVersionBefore || expectedVersion !== before) {
      throw new ConflictError({ reason: "version", recordId, version: before });
    }
    versionsBefore.set(recordId, before);
    return version;
  };

  const runRecordOperation = async (
    batched: Batched,
    op: TableRecordOperation,
  ): Promise<
    Changed<CreateRecordResult | UpdateRecordResult | DeleteRecordResult, RecordChange>
  > => {
    const { seq, at, table, createdInBatch, deletedInBatch } = batched;
    const written = versionAt(seq);
    switch (op.type) {
      case "createRecord": {
        const values = writtenValues(table, op.values);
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
        const values = writtenValues(table, op.values);
        const version = await requireVersionBefore(batched, op);
        await requireLiveTargets(db, table, values, createdInBatch);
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
      case "deleteRecord": {
        await requireVersionBefore(batched, op);
        const record = { tableId: table.id, recordId: op.recordId };
        const linked = await linkedConflict(
          db,
          record,
          (holding) =>
            holding.tableId === table.id &&
            (holding.recordId === op.recordId || deletedInBatch.has(holding.recordId)),
        );
        if (linked !== undefined) throw linked;
        return {
          result: deleteRecordResult.parse({}),
          change: {
            inverse: {
              type: "insertRecord",
              ...record,
              ...(await deleteRow(db, table, op.recordId)),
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
  function apply(
    op: DeleteRecordInput,
    options?: ApplyOptions,
  ): Promise<Applied<DeleteRecordResult>>;
  function apply<
    const Ops extends readonly [RecordOperationInput<F>, ...RecordOperationInput<F>[]],
  >(op: RecordBatchInput<F, Ops>, options?: ApplyOptions): Promise<Applied<RecordBatchResult<Ops>>>;
  function apply(input: unknown, options?: ApplyOptions) {
    return queue.run(async () => {
      const { seq, result } = await journaled(db, clock, options, async (appended, at) => {
        const table = await current();
        const batched: Batched = {
          seq: appended,
          at,
          table,
          versionsBefore: new Map(),
          createdInBatch: new Set(),
          deletedInBatch: deletedIn(input),
        };
        return changedOneOrBatch(
          await applyOneOrBatch(input, recordOperationOf(table), (op) =>
            runRecordOperation(batched, op),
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
          ...(await linkValuesOf(db, table.fields, id)),
        });
      }),
    query: (query) => queue.run(() => db.transaction(() => runQuery<F>(db, current, query))),
    recordSchema: () => queue.run(async () => recordSchemaOf(fieldShapesOf<F>(await current()))),
  };
};
