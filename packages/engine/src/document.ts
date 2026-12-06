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
import { runSchemaOperation } from "./schemaOperations.ts";
import { openSqlite } from "./sqlite.ts";
import { openTable, type Table } from "./table.ts";
import { undo } from "./undo.ts";

export type Document = {
  apply<const F extends readonly FieldInput[]>(
    op: CreateTableInput<F>,
    options?: ApplyOptions,
  ): Revised<CreateTableResult<F>>;
  apply(op: AddFieldInput, options?: ApplyOptions): Revised<AddFieldResult>;
  apply(op: RenameTableInput, options?: ApplyOptions): Revised<RenameTableResult>;
  apply(op: RenameFieldInput, options?: ApplyOptions): Revised<RenameFieldResult>;
  apply(op: DeleteTableInput, options?: ApplyOptions): Revised<DeleteTableResult>;
  apply(op: DeleteFieldInput, options?: ApplyOptions): Revised<DeleteFieldResult>;
  apply<const Ops extends readonly [SchemaOperationInput, ...SchemaOperationInput[]]>(
    op: SchemaBatchInput<Ops>,
    options?: ApplyOptions,
  ): Revised<SchemaBatchResult<Ops>>;
  apply(op: UndoInput, options?: ApplyOptions): Revised<UndoResult>;
  table<F extends FieldShapes>(tableId: TableId<F>): Table<F>;
  schema(): DocumentSchema;
  prune(options: PruneOptions): void;
  checkInvariants(): Violation[];
  close(): void;
};

export const openDocument = (path: string, options?: DocumentOptions): Document => {
  const { clock = Date.now } = documentOptions.parse(options ?? {});
  const db = openSqlite(path);
  createMetadata(db);
  createJournal(db);

  function apply<const F extends readonly FieldInput[]>(
    op: CreateTableInput<F>,
    options?: ApplyOptions,
  ): Revised<CreateTableResult<F>>;
  function apply(op: AddFieldInput, options?: ApplyOptions): Revised<AddFieldResult>;
  function apply(op: RenameTableInput, options?: ApplyOptions): Revised<RenameTableResult>;
  function apply(op: RenameFieldInput, options?: ApplyOptions): Revised<RenameFieldResult>;
  function apply(op: DeleteTableInput, options?: ApplyOptions): Revised<DeleteTableResult>;
  function apply(op: DeleteFieldInput, options?: ApplyOptions): Revised<DeleteFieldResult>;
  function apply<const Ops extends readonly [SchemaOperationInput, ...SchemaOperationInput[]]>(
    op: SchemaBatchInput<Ops>,
    options?: ApplyOptions,
  ): Revised<SchemaBatchResult<Ops>>;
  function apply(op: UndoInput, options?: ApplyOptions): Revised<UndoResult>;
  function apply(input: unknown, options?: ApplyOptions) {
    return hasType(input, "undo")
      ? journaled(db, clock, options, (undoSeq) =>
          undo(db, undoSeq, undoOperation.parse(input).seq),
        )
      : journaled(db, clock, options, (seq) =>
          changedOneOrBatch(
            applyOneOrBatch(input, schemaOperation, (op) => runSchemaOperation(db, seq, op)),
          ),
        );
  }

  return {
    apply,
    table: (tableId) => openTable(db, clock, tableId),
    schema: () => ({ revision: currentRevision(db), tables: listTables(db) }),
    prune: (options) => {
      const { keepLast } = pruneOptions.parse(options);
      db.transaction(() => {
        pruneJournal(db, keepLast);
        removeSoftDeletes(db, softDeletesOutsideJournal(db));
      });
    },
    checkInvariants: () => checkInvariants(db),
    close: () => db.close(),
  };
};
