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
import { createMetadata, listTables } from "./metadata.ts";
import { applySchemaOperation } from "./schemaOperations.ts";
import { openSqlite } from "./sqlite.ts";
import { openTable, type Table } from "./table.ts";

export type Document = {
  apply<const F extends readonly FieldInput[]>(
    op: CreateTableInput<F>,
  ): { result: CreateTableResult<F> };
  apply(op: AddFieldInput): { result: AddFieldResult };
  apply(op: RenameTableInput): { result: RenameTableResult };
  apply(op: RenameFieldInput): { result: RenameFieldResult };
  apply(op: DeleteTableInput): { result: DeleteTableResult };
  apply(op: DeleteFieldInput): { result: DeleteFieldResult };
  apply<const Ops extends readonly [SchemaOperationInput, ...SchemaOperationInput[]]>(
    op: SchemaBatchInput<Ops>,
  ): { result: SchemaBatchResult<Ops> };
  table<F extends FieldShapes>(tableId: TableId<F>): Table<F>;
  schema(): DocumentSchema;
  checkInvariants(): Violation[];
  close(): void;
};

export const openDocument = (path: string): Document => {
  const db = openSqlite(path);
  createMetadata(db);

  function apply<const F extends readonly FieldInput[]>(
    op: CreateTableInput<F>,
  ): { result: CreateTableResult<F> };
  function apply(op: AddFieldInput): { result: AddFieldResult };
  function apply(op: RenameTableInput): { result: RenameTableResult };
  function apply(op: RenameFieldInput): { result: RenameFieldResult };
  function apply(op: DeleteTableInput): { result: DeleteTableResult };
  function apply(op: DeleteFieldInput): { result: DeleteFieldResult };
  function apply<const Ops extends readonly [SchemaOperationInput, ...SchemaOperationInput[]]>(
    op: SchemaBatchInput<Ops>,
  ): { result: SchemaBatchResult<Ops> };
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
