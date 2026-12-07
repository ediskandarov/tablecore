import type {
  AddFieldInput,
  AddFieldResult,
  ApplyOptions,
  CreateTableInput,
  CreateTableResult,
  DeleteFieldInput,
  DeleteFieldResult,
  DeleteTableInput,
  DeleteTableResult,
  DocumentOptions,
  DocumentSchema,
  FieldInput,
  FieldShapes,
  PruneOptions,
  RenameFieldInput,
  RenameFieldResult,
  RenameTableInput,
  RenameTableResult,
  Revised,
  SchemaBatchInput,
  SchemaBatchResult,
  SchemaOperationInput,
  TableId,
  UndoInput,
  UndoResult,
} from "@tablecore/schema";
import {
  documentOptions,
  pruneOptions,
  schemaOperation,
  undo as undoOperation,
} from "@tablecore/schema";

import { applyOneOrBatch, hasType } from "./batch.ts";
import { checkInvariants, type Violation } from "./invariants.ts";
import {
  changedOneOrBatch,
  createJournal,
  currentRevision,
  journaled,
  pruneJournal,
  softDeletesOutsideJournal,
} from "./journal.ts";
import { createMetadata, listTables, removeSoftDeletes } from "./metadata.ts";
import { createQueue } from "./queue.ts";
import { runSchemaOperation } from "./schemaOperations.ts";
import { openSqlite } from "./sqlite.ts";
import { openTable, type Table } from "./table.ts";
import { undo } from "./undo.ts";

export type Document = {
  apply<const F extends readonly FieldInput[]>(
    op: CreateTableInput<F>,
    options?: ApplyOptions,
  ): Promise<Revised<CreateTableResult<F>>>;
  apply(op: AddFieldInput, options?: ApplyOptions): Promise<Revised<AddFieldResult>>;
  apply(op: RenameTableInput, options?: ApplyOptions): Promise<Revised<RenameTableResult>>;
  apply(op: RenameFieldInput, options?: ApplyOptions): Promise<Revised<RenameFieldResult>>;
  apply(op: DeleteTableInput, options?: ApplyOptions): Promise<Revised<DeleteTableResult>>;
  apply(op: DeleteFieldInput, options?: ApplyOptions): Promise<Revised<DeleteFieldResult>>;
  apply<const Ops extends readonly [SchemaOperationInput, ...SchemaOperationInput[]]>(
    op: SchemaBatchInput<Ops>,
    options?: ApplyOptions,
  ): Promise<Revised<SchemaBatchResult<Ops>>>;
  apply(op: UndoInput, options?: ApplyOptions): Promise<Revised<UndoResult>>;
  table<F extends FieldShapes>(tableId: TableId<F>): Promise<Table<F>>;
  schema(): Promise<DocumentSchema>;
  prune(options: PruneOptions): Promise<void>;
  checkInvariants(): Promise<Violation[]>;
  close(): Promise<void>;
};

const openStorage = async (path: string) => {
  const db = await openSqlite(path);
  try {
    await createMetadata(db);
    await createJournal(db);
    return db;
  } catch (error) {
    await db.close();
    throw error;
  }
};

export const openDocument = async (path: string, options?: DocumentOptions): Promise<Document> => {
  const { clock } = documentOptions.parse(options ?? {});
  const db = await openStorage(path);
  const queue = createQueue();

  function apply<const F extends readonly FieldInput[]>(
    op: CreateTableInput<F>,
    options?: ApplyOptions,
  ): Promise<Revised<CreateTableResult<F>>>;
  function apply(op: AddFieldInput, options?: ApplyOptions): Promise<Revised<AddFieldResult>>;
  function apply(op: RenameTableInput, options?: ApplyOptions): Promise<Revised<RenameTableResult>>;
  function apply(op: RenameFieldInput, options?: ApplyOptions): Promise<Revised<RenameFieldResult>>;
  function apply(op: DeleteTableInput, options?: ApplyOptions): Promise<Revised<DeleteTableResult>>;
  function apply(op: DeleteFieldInput, options?: ApplyOptions): Promise<Revised<DeleteFieldResult>>;
  function apply<const Ops extends readonly [SchemaOperationInput, ...SchemaOperationInput[]]>(
    op: SchemaBatchInput<Ops>,
    options?: ApplyOptions,
  ): Promise<Revised<SchemaBatchResult<Ops>>>;
  function apply(op: UndoInput, options?: ApplyOptions): Promise<Revised<UndoResult>>;
  function apply(input: unknown, options?: ApplyOptions) {
    return queue.run(() =>
      hasType(input, "undo")
        ? journaled(db, clock, options, (undoSeq) =>
            undo(db, undoSeq, undoOperation.parse(input).seq),
          )
        : journaled(db, clock, options, async (seq) =>
            changedOneOrBatch(
              await applyOneOrBatch(input, schemaOperation, (op) =>
                runSchemaOperation(db, seq, op),
              ),
            ),
          ),
    );
  }

  return {
    apply,
    table: (tableId) => queue.run(() => openTable(db, clock, queue, tableId)),
    schema: () =>
      queue.run(async () => ({
        revision: await currentRevision(db),
        tables: await listTables(db),
      })),
    prune: (options) =>
      queue.run(async () => {
        const { keepLast } = pruneOptions.parse(options);
        await db.transaction(async () => {
          await pruneJournal(db, keepLast);
          await removeSoftDeletes(db, await softDeletesOutsideJournal(db));
        });
      }),
    checkInvariants: () => queue.run(() => checkInvariants(db)),
    close: () => queue.close(() => db.close()),
  };
};
