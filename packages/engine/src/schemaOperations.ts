import {
  type AddFieldInput,
  type AddFieldResult,
  addFieldResult,
  type CreateTableInput,
  type CreateTableResult,
  createTableResult,
  type FieldInput,
  nameTaken,
  type SchemaOperation,
  schemaOperation,
} from "@tablecore/schema";
import { ZodError } from "zod";

import { findTable, insertField, insertTable, isTableNameTaken } from "./metadata.ts";
import { quote, type Sqlite } from "./sqlite.ts";

type Applied<R> = { result: R };

type Operation<T extends SchemaOperation["type"]> = Extract<SchemaOperation, { type: T }>;

const createTable = (db: Sqlite, op: Operation<"createTable">) => {
  if (isTableNameTaken(db, op.name)) {
    throw new ZodError([nameTaken(["name"], op.name, "Table")]);
  }
  const tableId = insertTable(db, op);
  const fieldIds = op.fields.map((field) => insertField(db, tableId, field));
  const columns = [
    `${quote("id")} INTEGER PRIMARY KEY AUTOINCREMENT`,
    ...op.fields.map((f) => quote(f.name)),
  ];
  db.run(`CREATE TABLE ${quote(op.name)} (${columns.join(", ")})`);
  return createTableResult.parse({ tableId, fieldIds });
};

const addField = (db: Sqlite, op: Operation<"addField">) => {
  const table = findTable(db, op.tableId);
  if (table.fields.some(({ name }) => name === op.name)) {
    throw new ZodError([nameTaken(["name"], op.name, "Field of the Table")]);
  }
  const fieldId = insertField(db, table.id, op);
  db.run(`ALTER TABLE ${quote(table.name)} ADD COLUMN ${quote(op.name)}`);
  return addFieldResult.parse({ fieldId });
};

const run = (db: Sqlite, op: SchemaOperation) => {
  switch (op.type) {
    case "createTable":
      return createTable(db, op);
    case "addField":
      return addField(db, op);
  }
};

export const schemaApply = (db: Sqlite) => {
  function apply<const F extends readonly FieldInput[]>(
    op: CreateTableInput<F>,
  ): Applied<CreateTableResult<F>>;
  function apply(op: AddFieldInput): Applied<AddFieldResult>;
  function apply(input: unknown): Applied<CreateTableResult | AddFieldResult> {
    const op = schemaOperation.parse(input);
    return db.transaction(() => ({ result: run(db, op) }));
  }
  return apply;
};
