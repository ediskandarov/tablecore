import { fieldId, tableId } from "@tablecore/schema";
import { z } from "zod";

import { codecs, storageClass } from "./codecs.ts";
import { listTables } from "./metadata.ts";
import { quote, type Sqlite } from "./sqlite.ts";

export const violation = z.strictObject({
  invariant: z.literal("storageClass"),
  tableId,
  fieldId,
  expected: storageClass,
  found: z.array(storageClass),
});

export type Violation = z.output<typeof violation>;

export const checkStorageClasses = (db: Sqlite): Violation[] =>
  listTables(db).flatMap((table) =>
    table.fields.flatMap((field) => {
      const expected = codecs[field.fieldType].storageClass;
      const column = quote(field.name);
      const found = db
        .all(
          `SELECT DISTINCT typeof(${column}) AS class FROM ${quote(table.name)} WHERE ${column} IS NOT NULL`,
        )
        .map((row) => storageClass.parse(row["class"]));
      return found.some((storageClass) => storageClass !== expected)
        ? [{ invariant: "storageClass", tableId: table.id, fieldId: field.id, expected, found }]
        : [];
    }),
  );
