import {
  type EngineColumn,
  engineColumns,
  type FieldMetadata,
  type FieldShapes,
  type Name,
  type RecordId,
  type RecordOf,
  recordSchemaOf,
} from "@tablecore/schema";
import { z } from "zod";

import { codecs, isCheckedOnRead } from "./codecs.ts";
import { isColumnField, isLinkField } from "./links.ts";
import { joinSql, quote, type SqlRow, type SqlValue } from "./sqlite.ts";

type RowColumn = { name: Name | EngineColumn; decode: z.ZodType };

const rowColumnsOf = (fields: readonly FieldMetadata[]): RowColumn[] => [
  ...engineColumns.map((name) => ({ name, decode: z.unknown() })),
  ...fields
    .filter(isColumnField)
    .map(({ name, fieldType }) => ({ name, decode: codecs[fieldType].decode.nullable() })),
];

export const rowColumnNamesOf = (fields: readonly FieldMetadata[]) =>
  rowColumnsOf(fields).map(({ name }) => name);

export const selectRowColumns = (fields: readonly FieldMetadata[]) =>
  joinSql(rowColumnNamesOf(fields).map(quote));

export type StoredRow = Record<string, SqlValue | readonly RecordId[]>;

export const storedRowDecoderOf = <F extends FieldShapes>(
  fields: readonly FieldMetadata[],
  rules: "readRules" | "allRules" = "readRules",
) => {
  const storage: z.ZodType = z.object(
    Object.fromEntries([
      ...rowColumnsOf(fields).map(({ name, decode }) => [name, decode]),
      ...fields.filter(isLinkField).map(({ name }) => [name, z.unknown()]),
    ]),
  );
  const uncheckedValues =
    rules === "allRules"
      ? []
      : fields
          .filter(isColumnField)
          .filter(({ fieldType }) => !isCheckedOnRead(fieldType))
          .map(({ name }) => [name, z.unknown()]);
  const decoder: z.ZodType = storage
    .pipe(recordSchemaOf(fields).extend(Object.fromEntries(uncheckedValues)))
    .transform(({ id, version, created_at, updated_at, ...values }) => ({
      id,
      version,
      created_at,
      updated_at,
      ...values,
    }));
  return decoder as z.ZodType<RecordOf<F>, SqlRow | StoredRow>;
};
