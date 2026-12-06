import {
  type FieldShapes,
  type FieldType,
  fieldValue,
  type FieldValueInput,
  type RecordOf,
  recordSchemaOf,
} from "@tablecore/schema";
import { z } from "zod";

import type { SqlRow, SqlValue } from "./sqlite.ts";

export const storageClass = z.enum(["integer", "real", "text", "blob"]);

export type StorageClass = z.output<typeof storageClass>;

type Codec<T extends FieldType> = {
  storageClass: StorageClass;
  encode: z.ZodType<SqlValue, FieldValueInput<T>>;
  decode: z.ZodType<FieldValueInput<T>, SqlValue>;
  placeholder?: string;
};

export const codecs = {
  text: { storageClass: "text", encode: fieldValue.text, decode: z.string() },
  number: {
    storageClass: "real",
    encode: fieldValue.number,
    decode: z.number(),
    placeholder: "CAST(? AS REAL)",
  },
  checkbox: {
    storageClass: "integer",
    encode: fieldValue.checkbox.transform((checked) => (checked ? 1 : 0)),
    decode: z.literal([0, 1]).transform((stored) => stored === 1),
  },
  date: { storageClass: "text", encode: fieldValue.date, decode: z.string() },
} satisfies { [T in FieldType]: Codec<T> };

export const placeholderOf = (fieldType: FieldType) => {
  const codec: Codec<FieldType> = codecs[fieldType];
  return codec.placeholder ?? "?";
};

export const storedRecordOf = <const F extends FieldShapes>(fields: F) => {
  const decoded: z.ZodType = z.object({
    id: z.unknown(),
    ...Object.fromEntries(fields.map((f) => [f.name, codecs[f.fieldType].decode.nullable()])),
  });
  return decoded.pipe(recordSchemaOf(fields)) as z.ZodType<RecordOf<F>, SqlRow>;
};
