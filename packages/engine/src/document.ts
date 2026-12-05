import { schemaOperation } from "@tablecore/schema";
import { ZodError } from "zod";

import { checkStorageClasses, type Violation } from "./invariants.ts";
import {
  createMetadata,
  insertField,
  insertTable,
  isTableNameTaken,
  listTables,
  type TableMetadata,
} from "./metadata.ts";
import { openSqlite, quote } from "./sqlite.ts";
import { openTable, type Table } from "./table.ts";

export type Document = {
  apply(op: unknown): { result: { tableId: number; fieldIds: number[] } };
  table(tableId: number): Table;
  schema(): { tables: TableMetadata[] };
  checkInvariants(): Violation[];
  close(): void;
};

export const openDocument = (path: string): Document => {
  const db = openSqlite(path);
  createMetadata(db);

  return {
    apply: (input) => {
      const op = schemaOperation.parse(input);
      if (isTableNameTaken(db, op.name)) {
        throw new ZodError([
          {
            code: "custom",
            path: ["name"],
            message: "This Name is already used by another Table",
            input: op.name,
          },
        ]);
      }
      return db.transaction(() => {
        const tableId = insertTable(db, op.name, op.label);
        const fieldIds = op.fields.map((field) => insertField(db, tableId, field));
        const columns = [
          `${quote("id")} INTEGER PRIMARY KEY AUTOINCREMENT`,
          ...op.fields.map((f) => quote(f.name)),
        ];
        db.run(`CREATE TABLE ${quote(op.name)} (${columns.join(", ")})`);
        return { result: { tableId, fieldIds } };
      });
    },
    table: (tableId) => openTable(db, tableId),
    schema: () => ({ tables: listTables(db) }),
    checkInvariants: () => checkStorageClasses(db),
    close: () => db.close(),
  };
};
