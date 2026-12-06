import {
  type CreateTableInput,
  type CreateTableResult,
  createTableResult,
  type DocumentSchema,
  type FieldInput,
  type FieldShapes,
  nameTaken,
  schemaOperation,
  type TableId,
} from "@tablecore/schema";
import { ZodError } from "zod";

import { checkStorageClasses, type Violation } from "./invariants.ts";
import {
  createMetadata,
  insertField,
  insertTable,
  isTableNameTaken,
  listTables,
} from "./metadata.ts";
import { openSqlite, quote } from "./sqlite.ts";
import { openTable, type Table } from "./table.ts";

export type Document = {
  apply<const F extends readonly FieldInput[]>(
    op: CreateTableInput<F>,
  ): { result: CreateTableResult<F> };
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
  function apply(input: unknown): { result: CreateTableResult } {
    const op = schemaOperation.parse(input);
    if (isTableNameTaken(db, op.name)) {
      throw new ZodError([nameTaken(["name"], op.name, "Table")]);
    }
    return db.transaction(() => {
      const tableId = insertTable(db, op);
      const fieldIds = op.fields.map((field) => insertField(db, tableId, field));
      const columns = [
        `${quote("id")} INTEGER PRIMARY KEY AUTOINCREMENT`,
        ...op.fields.map((f) => quote(f.name)),
      ];
      db.run(`CREATE TABLE ${quote(op.name)} (${columns.join(", ")})`);
      return { result: createTableResult.parse({ tableId, fieldIds }) };
    });
  }

  return {
    apply,
    table: (tableId) => openTable(db, tableId),
    schema: () => ({ tables: listTables(db) }),
    checkInvariants: () => checkStorageClasses(db),
    close: () => db.close(),
  };
};
