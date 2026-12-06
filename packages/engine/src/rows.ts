import {
  type EngineColumn,
  engineColumns,
  type FieldMetadata,
  type FieldShapes,
  type Name,
  type RecordOf,
  recordSchemaOf,
} from "@tablecore/schema";
import { z } from "zod";

import { codecs } from "./codecs.ts";
import { joinSql, quote, type SqlRow } from "./sqlite.ts";

type RowColumn = { name: Name | EngineColumn; decode: z.ZodType };

const rowColumnsOf = (fields: readonly FieldMetadata[]): RowColumn[] => [
  ...engineColumns.map((name) => ({ name, decode: z.unknown() })),
  ...fields.map(({ name, fieldType }) => ({ name, decode: codecs[fieldType].decode.nullable() })),
];

export const rowColumnNamesOf = (fields: readonly FieldMetadata[]) =>
  rowColumnsOf(fields).map(({ name }) => name);

export const selectRowColumns = (fields: readonly FieldMetadata[]) =>
  joinSql(rowColumnNamesOf(fields).map(quote));

export const storedRowDecoderOf = <F extends FieldShapes>(fields: readonly FieldMetadata[]) => {
  const storage: z.ZodType = z.object(
    Object.fromEntries(rowColumnsOf(fields).map(({ name, decode }) => [name, decode])),
  );
  const decoder: z.ZodType = storage
    .pipe(recordSchemaOf(fields))
    .transform(({ id, version, ...values }) => ({ id, version, ...values }));
  return decoder as z.ZodType<RecordOf<F>, SqlRow>;
};
