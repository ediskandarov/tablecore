import { codecs } from "./codecs.ts";
import { listTables } from "./metadata.ts";
import { quote, type Sqlite } from "./sqlite.ts";

export type Violation = {
  invariant: "storageClass";
  tableId: number;
  fieldId: number;
  expected: string;
  found: string[];
};

export const checkStorageClasses = (db: Sqlite): Violation[] =>
  listTables(db).flatMap((table) =>
    table.fields.flatMap((field) => {
      const expected = codecs[field.fieldType].storageClass;
      const column = quote(field.name);
      const found = db
        .all(
          `SELECT DISTINCT typeof(${column}) AS class FROM ${quote(table.name)} WHERE ${column} IS NOT NULL`,
        )
        .map((row) => String(row["class"]));
      return found.some((storageClass) => storageClass !== expected)
        ? [{ invariant: "storageClass", tableId: table.id, fieldId: field.id, expected, found }]
        : [];
    }),
  );
