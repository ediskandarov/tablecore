import type {
  AddFieldInput,
  AddFieldResult,
  CreateTableInput,
  CreateTableResult,
  DeleteFieldInput,
  DeleteFieldResult,
  DeleteTableInput,
  DeleteTableResult,
  DocumentSchema,
  FieldInput,
  FieldShapes,
  PruneOptions,
  RenameFieldInput,
  RenameFieldResult,
  RenameTableInput,
  RenameTableResult,
  SchemaBatchInput,
  SchemaBatchResult,
  SchemaOperationInput,
  TableId,
  UndoInput,
  UndoResult,
} from "@tablecore/schema";
import { pruneOptions, undo as undoOperation } from "@tablecore/schema";

import { hasType } from "./batch.ts";
import { checkInvariants, type Violation } from "./invariants.ts";
import {
  type Applied,
  createJournal,
  journaled,
  pruneJournal,
  softDeletesOutsideJournal,
} from "./journal.ts";
import { createMetadata, listTables, removeSoftDeletes } from "./metadata.ts";
import { applySchemaOperation } from "./schemaOperations.ts";
import { openSqlite } from "./sqlite.ts";
import { openTable, type Table } from "./table.ts";
import { undo } from "./undo.ts";

export type Document = {
  apply<const F extends readonly FieldInput[]>(
    op: CreateTableInput<F>,
  ): Applied<CreateTableResult<F>>;
  apply(op: AddFieldInput): Applied<AddFieldResult>;
  apply(op: RenameTableInput): Applied<RenameTableResult>;
  apply(op: RenameFieldInput): Applied<RenameFieldResult>;
  apply(op: DeleteTableInput): Applied<DeleteTableResult>;
  apply(op: DeleteFieldInput): Applied<DeleteFieldResult>;
  apply<const Ops extends readonly [SchemaOperationInput, ...SchemaOperationInput[]]>(
    op: SchemaBatchInput<Ops>,
  ): Applied<SchemaBatchResult<Ops>>;
  apply(op: UndoInput): Applied<UndoResult>;
  table<F extends FieldShapes>(tableId: TableId<F>): Table<F>;
  schema(): DocumentSchema;
  prune(options: PruneOptions): void;
  checkInvariants(): Violation[];
  close(): void;
};

export const openDocument = (path: string): Document => {
  const db = openSqlite(path);
  createMetadata(db);
  createJournal(db);

  function apply<const F extends readonly FieldInput[]>(
    op: CreateTableInput<F>,
  ): Applied<CreateTableResult<F>>;
  function apply(op: AddFieldInput): Applied<AddFieldResult>;
  function apply(op: RenameTableInput): Applied<RenameTableResult>;
  function apply(op: RenameFieldInput): Applied<RenameFieldResult>;
  function apply(op: DeleteTableInput): Applied<DeleteTableResult>;
  function apply(op: DeleteFieldInput): Applied<DeleteFieldResult>;
  function apply<const Ops extends readonly [SchemaOperationInput, ...SchemaOperationInput[]]>(
    op: SchemaBatchInput<Ops>,
  ): Applied<SchemaBatchResult<Ops>>;
  function apply(op: UndoInput): Applied<UndoResult>;
  function apply(input: unknown) {
    return hasType(input, "undo")
      ? journaled(db, (undoSeq) => undo(db, undoSeq, undoOperation.parse(input).seq))
      : applySchemaOperation(db, input);
  }

  return {
    apply,
    table: (tableId) => openTable(db, tableId),
    schema: () => ({ tables: listTables(db) }),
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
