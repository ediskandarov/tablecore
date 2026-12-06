import {
  addFieldResult,
  batchOf,
  createTableResult,
  deleteFieldResult,
  deleteTableResult,
  type Name,
  nameTaken,
  renameFieldResult,
  renameTableResult,
  type SchemaOperation,
  schemaOperation,
} from "@tablecore/schema";
import { z } from "zod";

import { eachAt } from "./errors.ts";
import {
  deletedColumnName,
  deletedTableName,
  findField,
  findTable,
  insertField,
  insertTable,
  isFieldNameTaken,
  isTableNameTaken,
  markFieldDeleted,
  markTableDeleted,
  updateField,
  updateTable,
} from "./metadata.ts";
import { quote, type Sqlite } from "./sqlite.ts";

type SchemaOperationOf<T extends SchemaOperation["type"]> = Extract<SchemaOperation, { type: T }>;

const nameTakenError = (name: Name, owner: Parameters<typeof nameTaken>[2]) =>
  new z.ZodError([nameTaken(["name"], name, owner)]);

const createTable = (db: Sqlite, op: SchemaOperationOf<"createTable">) => {
  if (isTableNameTaken(db, op.name)) throw nameTakenError(op.name, "Table");
  const tableId = insertTable(db, op);
  const fieldIds = op.fields.map((field) => insertField(db, tableId, field));
  const columns = [
    `${quote("id")} INTEGER PRIMARY KEY AUTOINCREMENT`,
    ...op.fields.map((f) => quote(f.name)),
  ];
  db.run(`CREATE TABLE ${quote(op.name)} (${columns.join(", ")})`);
  return createTableResult.parse({ tableId, fieldIds });
};

const addField = (db: Sqlite, op: SchemaOperationOf<"addField">) => {
  const table = findTable(db, op.tableId);
  if (isFieldNameTaken(db, table.id, op.name)) throw nameTakenError(op.name, "Field of the Table");
  const fieldId = insertField(db, table.id, op);
  db.run(`ALTER TABLE ${quote(table.name)} ADD COLUMN ${quote(op.name)}`);
  return addFieldResult.parse({ fieldId });
};

const renameTable = (db: Sqlite, op: SchemaOperationOf<"renameTable">) => {
  const table = findTable(db, op.tableId);
  const name = op.name ?? table.name;
  if (name !== table.name) {
    if (isTableNameTaken(db, name)) throw nameTakenError(name, "Table");
    db.run(`ALTER TABLE ${quote(table.name)} RENAME TO ${quote(name)}`);
  }
  updateTable(db, table.id, { name, label: op.label ?? table.label });
  return renameTableResult.parse({});
};

const renameField = (db: Sqlite, op: SchemaOperationOf<"renameField">) => {
  const { table, field } = findField(db, op.fieldId);
  const name = op.name ?? field.name;
  if (name !== field.name) {
    if (isFieldNameTaken(db, table.id, name)) throw nameTakenError(name, "Field of the Table");
    db.run(`ALTER TABLE ${quote(table.name)} RENAME COLUMN ${quote(field.name)} TO ${quote(name)}`);
  }
  updateField(db, field.id, { name, label: op.label ?? field.label });
  return renameFieldResult.parse({});
};

const deleteTable = (db: Sqlite, op: SchemaOperationOf<"deleteTable">) => {
  const table = findTable(db, op.tableId);
  markTableDeleted(db, table.id);
  db.run(`ALTER TABLE ${quote(table.name)} RENAME TO ${quote(deletedTableName(table.id))}`);
  return deleteTableResult.parse({});
};

const deleteField = (db: Sqlite, op: SchemaOperationOf<"deleteField">) => {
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
    case "renameTable":
      return renameTable(db, op);
    case "renameField":
      return renameField(db, op);
    case "deleteTable":
      return deleteTable(db, op);
    case "deleteField":
      return deleteField(db, op);
  }
};

const schemaRequest = z.discriminatedUnion("type", [
  ...schemaOperation.options,
  batchOf(z.unknown()),
]);

export const applySchemaOperation = (db: Sqlite, input: unknown) => {
  const request = schemaRequest.parse(input);
  return db.transaction(() => ({
    result:
      request.type === "batch"
        ? eachAt(request.operations, (op) => run(db, schemaOperation.parse(op)))
        : run(db, request),
  }));
};
