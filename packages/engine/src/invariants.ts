import {
  fieldId,
  type FieldMetadata,
  type Name,
  type TableId,
  tableId,
  type TableMetadata,
} from "@tablecore/schema";
import { z } from "zod";

import { codecs, storageClass } from "./codecs.ts";
import {
  deletedColumnName,
  deletedFieldsOf,
  deletedTableName,
  listDeletedTables,
  listTables,
} from "./metadata.ts";
import { quote, type Sqlite } from "./sqlite.ts";

const storageClassViolation = z.strictObject({
  invariant: z.literal("storageClass"),
  tableId,
  fieldId,
  expected: storageClass,
  found: z.array(storageClass),
});

const physicalSchema = z.literal("physicalSchema");

const physicalSchemaViolation = z.discriminatedUnion("problem", [
  z.strictObject({
    invariant: physicalSchema,
    problem: z.enum(["missingTable", "extraTable"]),
    table: z.string(),
  }),
  z.strictObject({
    invariant: physicalSchema,
    problem: z.enum(["missingColumn", "extraColumn"]),
    table: z.string(),
    column: z.string(),
  }),
  z.strictObject({
    invariant: physicalSchema,
    problem: z.literal("declaredType"),
    table: z.string(),
    column: z.string(),
    declaredType: z.string(),
  }),
]);

export const violation = z.discriminatedUnion("invariant", [
  storageClassViolation,
  physicalSchemaViolation,
]);

export type Violation = z.output<typeof violation>;

const metadataTables = new Set(["_tables", "_fields"]);

const isEngineTable = (name: string) => metadataTables.has(name) || name.startsWith("sqlite_");

const sqlTables = (db: Sqlite) =>
  db
    .all(`SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name`)
    .map((row) => z.string().parse(row["name"]))
    .filter((name) => !isEngineTable(name));

const sqlColumn = z.object({ name: z.string(), type: z.string() });

const sqlColumnsOf = (db: Sqlite, table: string) =>
  db
    .all(`SELECT name, type FROM pragma_table_xinfo(?)`, [table])
    .map((row) => sqlColumn.parse(row));

const missingFrom = (actual: Iterable<string>, expected: Iterable<string>) => {
  const present = new Set(actual);
  return [...expected].filter((name) => !present.has(name));
};

type PhysicalColumn = { name: Name | `_field_${number}`; field: FieldMetadata };

type PhysicalTable = {
  tableId: TableId;
  name: Name | `_table_${number}`;
  columns: PhysicalColumn[];
};

const expectedLayout = (db: Sqlite): PhysicalTable[] => {
  const columnsOf = (table: TableMetadata): PhysicalColumn[] => [
    ...table.fields.map((field) => ({ name: field.name, field })),
    ...deletedFieldsOf(db, table.id).map((field) => ({ name: deletedColumnName(field.id), field })),
  ];
  return [
    ...listTables(db).map((table) => ({
      tableId: table.id,
      name: table.name,
      columns: columnsOf(table),
    })),
    ...listDeletedTables(db).map((table) => ({
      tableId: table.id,
      name: deletedTableName(table.id),
      columns: columnsOf(table),
    })),
  ];
};

const checkTable = (db: Sqlite, table: PhysicalTable): Violation[] => {
  const sqlColumns = sqlColumnsOf(db, table.name);
  const columns = sqlColumns.map((column) => column.name);
  const expected = ["id", ...table.columns.map((column) => column.name)];
  const columnViolation =
    (problem: "missingColumn" | "extraColumn") =>
    (column: string): Violation => ({
      invariant: "physicalSchema",
      problem,
      table: table.name,
      column,
    });
  return [
    ...missingFrom(columns, expected).map(columnViolation("missingColumn")),
    ...missingFrom(expected, columns).map(columnViolation("extraColumn")),
    ...sqlColumns
      .filter((column) => column.name !== "id" && column.type !== "")
      .map((column): Violation => ({
        invariant: "physicalSchema",
        problem: "declaredType",
        table: table.name,
        column: column.name,
        declaredType: column.type,
      })),
    ...checkStorageClasses(
      db,
      table,
      table.columns.filter((column) => columns.includes(column.name)),
    ),
  ];
};

const checkStorageClasses = (
  db: Sqlite,
  table: PhysicalTable,
  columns: PhysicalColumn[],
): Violation[] =>
  columns.flatMap(({ name, field }) => {
    const expected = codecs[field.fieldType].storageClass;
    const column = quote(name);
    const found = db
      .all(
        `SELECT DISTINCT typeof(${column}) AS class FROM ${quote(table.name)} WHERE ${column} IS NOT NULL`,
      )
      .map((row) => storageClass.parse(row["class"]));
    return found.some((storageClass) => storageClass !== expected)
      ? [{ invariant: "storageClass", tableId: table.tableId, fieldId: field.id, expected, found }]
      : [];
  });

export const checkInvariants = (db: Sqlite): Violation[] => {
  const tables = expectedLayout(db);
  const present = sqlTables(db);
  const tableViolation =
    (problem: "missingTable" | "extraTable") =>
    (table: string): Violation => ({ invariant: "physicalSchema", problem, table });
  const expected = tables.map((table) => table.name);
  return [
    ...missingFrom(present, expected).map(tableViolation("missingTable")),
    ...missingFrom(expected, present).map(tableViolation("extraTable")),
    ...tables
      .filter((table) => present.includes(table.name))
      .flatMap((table) => checkTable(db, table)),
  ];
};
