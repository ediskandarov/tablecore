import {
  type AddFieldInput,
  type AddFieldResult,
  addFieldResult,
  type CreateTableInput,
  type CreateTableResult,
  createTableResult,
  type DeleteFieldInput,
  type DeleteFieldResult,
  deleteFieldResult,
  type DeleteTableInput,
  type DeleteTableResult,
  deleteTableResult,
  type FieldInput,
  nameTaken,
  type SchemaOperation,
  schemaOperation,
} from "@tablecore/schema";
import { ZodError } from "zod";

import {
  deletedColumnName,
  deletedTableName,
  findField,
  findTable,
  insertField,
  insertTable,
  isTableNameTaken,
  markFieldDeleted,
  markTableDeleted,
} from "./metadata.ts";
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

const deleteTable = (db: Sqlite, op: Operation<"deleteTable">) => {
  const table = findTable(db, op.tableId);
  markTableDeleted(db, table.id);
  db.run(`ALTER TABLE ${quote(table.name)} RENAME TO ${quote(deletedTableName(table.id))}`);
  return deleteTableResult.parse({});
};

const deleteField = (db: Sqlite, op: Operation<"deleteField">) => {
  const { table, field } = findField(db, op.fieldId);
  markFieldDeleted(db, field.id);
  db.run(
    `ALTER TABLE ${quote(table.name)} RENAME COLUMN ${quote(field.name)} TO ${quote(deletedColumnName(field.id))}`,
  );
  return deleteFieldResult.parse({});
};

const run = (db: Sqlite, op: SchemaOperation) => {
  switch (op.type) {
    case "createTable":
      return createTable(db, op);
    case "addField":
      return addField(db, op);
    case "deleteTable":
      return deleteTable(db, op);
    case "deleteField":
      return deleteField(db, op);
  }
};

export const schemaApply = (db: Sqlite) => {
  function apply<const F extends readonly FieldInput[]>(
    op: CreateTableInput<F>,
  ): Applied<CreateTableResult<F>>;
  function apply(op: AddFieldInput): Applied<AddFieldResult>;
  function apply(op: DeleteTableInput): Applied<DeleteTableResult>;
  function apply(op: DeleteFieldInput): Applied<DeleteFieldResult>;
  function apply(input: unknown): Applied<ReturnType<typeof run>> {
    const op = schemaOperation.parse(input);
    return db.transaction(() => ({ result: run(db, op) }));
  }
  return apply;
};
