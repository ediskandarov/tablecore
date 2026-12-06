import type { DocumentSchema, FieldShapes, TableId } from "@tablecore/schema";

import { checkStorageClasses, type Violation } from "./invariants.ts";
import { createMetadata, listTables } from "./metadata.ts";
import { schemaApply } from "./schemaOperations.ts";
import { openSqlite } from "./sqlite.ts";
import { openTable, type Table } from "./table.ts";

export type Document = {
  apply: ReturnType<typeof schemaApply>;
  table<F extends FieldShapes>(tableId: TableId<F>): Table<F>;
  schema(): DocumentSchema;
  checkInvariants(): Violation[];
  close(): void;
};

export const openDocument = (path: string): Document => {
  const db = openSqlite(path);
  createMetadata(db);

  return {
    apply: schemaApply(db),
    table: (tableId) => openTable(db, tableId),
    schema: () => ({ tables: listTables(db) }),
    checkInvariants: () => checkStorageClasses(db),
    close: () => db.close(),
  };
};
