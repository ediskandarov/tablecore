import {
  addFieldResult,
  createTableResult,
  deleteFieldResult,
  deleteTableResult,
  type EngineColumn,
  engineColumn,
  engineColumns,
  type FieldId,
  type FieldInput,
  type Name,
  nameTaken,
  renameFieldResult,
  renameTableResult,
  type SchemaOperation,
  type Seq,
  type TableId,
} from "@tablecore/schema";
import { ZodError } from "zod";

import { type Changed, type SchemaChange, touched } from "./actions.ts";
import { UnknownIdError } from "./errors.ts";
import { createLinkTable, isColumnField, isLinkField } from "./links.ts";
import {
  deletedColumnName,
  deletedTableName,
  findDeletedField,
  findDeletedTable,
  findField,
  findTable,
  insertField,
  insertTable,
  isFieldNameTaken,
  isTableLive,
  isTableNameTaken,
  linkFieldsInto,
  markFieldDeleted,
  markFieldRestored,
  markTableDeleted,
  markTableRestored,
  updateField,
  updateTable,
} from "./metadata.ts";
import { joinSql, quote, type Sql, sql, type Sqlite } from "./sqlite.ts";

type SchemaOperationOf<T extends SchemaOperation["type"]> = Extract<SchemaOperation, { type: T }>;

type TableRename = Omit<SchemaOperationOf<"renameTable">, "type">;

type FieldRename = Omit<SchemaOperationOf<"renameField">, "type">;

const nameTakenError = (name: Name, owner: Parameters<typeof nameTaken>[2]) =>
  new ZodError([nameTaken(["name"], name, owner)]);

const requireUnlinked = async (db: Sqlite, table: TableId) => {
  const holdingFieldNames = await Promise.all(
    (await linkFieldsInto(db, table)).map(
      async ({ tableId, field }) => `${(await findTable(db, tableId)).name}.${field.name}`,
    ),
  );
  if (holdingFieldNames.length === 0) return;
  throw new ZodError([
    {
      code: "custom",
      path: ["tableId"],
      message: `Link Fields of other Tables point at this Table: ${holdingFieldNames.join(", ")}`,
      input: table,
    },
  ]);
};

const requireLiveTarget = async (db: Sqlite, field: FieldInput, path: PropertyKey[]) => {
  if (isLinkField(field) && !(await isTableLive(db, field.targetTableId))) {
    throw new UnknownIdError("table", field.targetTableId, path);
  }
};

const engineColumnTypes: Record<EngineColumn, Sql> = {
  [engineColumn.id]: sql`INTEGER PRIMARY KEY AUTOINCREMENT`,
  [engineColumn.version]: sql`INTEGER`,
  [engineColumn.createdAt]: sql`TEXT`,
  [engineColumn.updatedAt]: sql`TEXT`,
};

const createTable = async (db: Sqlite, op: SchemaOperationOf<"createTable">) => {
  if (await isTableNameTaken(db, op.name)) throw nameTakenError(op.name, "Table");
  for (const [index, field] of op.fields.entries()) {
    await requireLiveTarget(db, field, ["fields", index, "targetTableId"]);
  }
  const tableId = await insertTable(db, op);
  const fieldIds: FieldId[] = [];
  for (const field of op.fields) fieldIds.push(await insertField(db, tableId, field));
  const columns = [
    ...engineColumns.map((name) => sql`${quote(name)} ${engineColumnTypes[name]}`),
    ...op.fields.filter(isColumnField).map((f) => quote(f.name)),
  ];
  await db.run(sql`CREATE TABLE ${quote(op.name)} (${joinSql(columns)})`);
  for (const [index, field] of op.fields.entries()) {
    const fieldId = fieldIds[index];
    if (isLinkField(field) && fieldId !== undefined) await createLinkTable(db, fieldId);
  }
  return {
    result: createTableResult.parse({ tableId, fieldIds }),
    change: {
      inverse: { type: "deleteTable", tableId },
      touches: touched.table(tableId, op.name),
    },
  } satisfies Changed<unknown, SchemaChange>;
};

const addField = async (db: Sqlite, op: SchemaOperationOf<"addField">) => {
  const table = await findTable(db, op.tableId);
  if (await isFieldNameTaken(db, table.id, op.name)) {
    throw nameTakenError(op.name, "Field of the Table");
  }
  await requireLiveTarget(db, op, ["targetTableId"]);
  const fieldId = await insertField(db, table.id, op);
  if (isLinkField(op)) await createLinkTable(db, fieldId);
  else await db.run(sql`ALTER TABLE ${quote(table.name)} ADD COLUMN ${quote(op.name)}`);
  return {
    result: addFieldResult.parse({ fieldId }),
    change: {
      inverse: { type: "deleteField", tableId: table.id, fieldId },
      touches: touched.field(table.id, fieldId, op.name),
    },
  } satisfies Changed<unknown, SchemaChange>;
};

export const renameTable = async (db: Sqlite, op: TableRename) => {
  const table = await findTable(db, op.tableId);
  const name = op.name ?? table.name;
  if (name !== table.name) {
    if (await isTableNameTaken(db, name)) throw nameTakenError(name, "Table");
    await db.run(sql`ALTER TABLE ${quote(table.name)} RENAME TO ${quote(name)}`);
  }
  await updateTable(db, table.id, { name, label: op.label ?? table.label });
  return {
    result: renameTableResult.parse({}),
    change: {
      inverse: { type: "renameTable", tableId: table.id, name: table.name, label: table.label },
      touches: touched.table(table.id, name),
    },
  } satisfies Changed<unknown, SchemaChange>;
};

export const renameField = async (db: Sqlite, op: FieldRename) => {
  const { table, field } = await findField(db, op.fieldId);
  const name = op.name ?? field.name;
  if (name !== field.name && (await isFieldNameTaken(db, table.id, name))) {
    throw nameTakenError(name, "Field of the Table");
  }
  if (name !== field.name && isColumnField(field)) {
    await db.run(
      sql`ALTER TABLE ${quote(table.name)} RENAME COLUMN ${quote(field.name)} TO ${quote(name)}`,
    );
  }
  await updateField(db, field.id, { name, label: op.label ?? field.label });
  return {
    result: renameFieldResult.parse({}),
    change: {
      inverse: {
        type: "renameField",
        tableId: table.id,
        fieldId: field.id,
        name: field.name,
        label: field.label,
      },
      touches: touched.field(table.id, field.id, name),
    },
  } satisfies Changed<unknown, SchemaChange>;
};

export const deleteTable = async (db: Sqlite, seq: Seq, tableId: TableId) => {
  const table = await findTable(db, tableId);
  await requireUnlinked(db, table.id);
  await markTableDeleted(db, table.id, seq);
  await db.run(
    sql`ALTER TABLE ${quote(table.name)} RENAME TO ${quote(deletedTableName(table.id))}`,
  );
  return {
    result: deleteTableResult.parse({}),
    change: {
      inverse: { type: "restoreTable", tableId: table.id, name: table.name },
      touches: touched.table(table.id),
    },
  } satisfies Changed<unknown, SchemaChange>;
};

export const deleteField = async (db: Sqlite, seq: Seq, fieldId: FieldId) => {
  const { table, field } = await findField(db, fieldId);
  await markFieldDeleted(db, field.id, seq);
  if (isColumnField(field)) {
    await db.run(
      sql`ALTER TABLE ${quote(table.name)} RENAME COLUMN ${quote(field.name)} TO ${quote(deletedColumnName(field.id))}`,
    );
  }
  return {
    result: deleteFieldResult.parse({}),
    change: {
      inverse: { type: "restoreField", tableId: table.id, fieldId: field.id, name: field.name },
      touches: touched.field(table.id, field.id),
    },
  } satisfies Changed<unknown, SchemaChange>;
};

export const restoreTable = async (db: Sqlite, tableId: TableId) => {
  const table = await findDeletedTable(db, tableId);
  if (await isTableNameTaken(db, table.name)) throw nameTakenError(table.name, "Table");
  await markTableRestored(db, table.id);
  await db.run(
    sql`ALTER TABLE ${quote(deletedTableName(table.id))} RENAME TO ${quote(table.name)}`,
  );
  return {
    result: undefined,
    change: {
      inverse: { type: "deleteTable", tableId: table.id },
      touches: touched.table(table.id, table.name),
    },
  } satisfies Changed<undefined, SchemaChange>;
};

export const restoreField = async (db: Sqlite, tableId: TableId, fieldId: FieldId) => {
  const table = await findTable(db, tableId);
  const field = await findDeletedField(db, table.id, fieldId);
  if (await isFieldNameTaken(db, table.id, field.name)) {
    throw nameTakenError(field.name, "Field of the Table");
  }
  await markFieldRestored(db, field.id);
  if (isColumnField(field)) {
    await db.run(
      sql`ALTER TABLE ${quote(table.name)} RENAME COLUMN ${quote(deletedColumnName(field.id))} TO ${quote(field.name)}`,
    );
  }
  return {
    result: undefined,
    change: {
      inverse: { type: "deleteField", tableId: table.id, fieldId: field.id },
      touches: touched.field(table.id, field.id, field.name),
    },
  } satisfies Changed<undefined, SchemaChange>;
};

export const runSchemaOperation = (
  db: Sqlite,
  seq: Seq,
  op: SchemaOperation,
): Promise<Changed<unknown, SchemaChange>> => {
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
      return deleteTable(db, seq, op.tableId);
    case "deleteField":
      return deleteField(db, seq, op.fieldId);
  }
};
