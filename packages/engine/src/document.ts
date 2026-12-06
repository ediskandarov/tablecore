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
  RenameFieldInput,
  RenameFieldResult,
  RenameTableInput,
  RenameTableResult,
  SchemaBatchInput,
  SchemaBatchResult,
  SchemaOperationInput,
  TableId,
} from "@tablecore/schema";

import { checkInvariants, type Violation } from "./invariants.ts";
import { type Applied, createJournal } from "./journal.ts";
import { createMetadata, listTables } from "./metadata.ts";
import { applySchemaOperation } from "./schemaOperations.ts";
import { openSqlite } from "./sqlite.ts";
import { openTable, type Table } from "./table.ts";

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
  table<F extends FieldShapes>(tableId: TableId<F>): Table<F>;
  schema(): DocumentSchema;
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
  function apply(input: unknown) {
    return applySchemaOperation(db, input);
  }

  return {
    apply,
    table: (tableId) => openTable(db, tableId),
    schema: () => ({ tables: listTables(db) }),
    checkInvariants: () => checkInvariants(db),
    close: () => db.close(),
  };
};
