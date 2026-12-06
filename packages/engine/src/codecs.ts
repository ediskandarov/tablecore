import { type ColumnFieldType, fieldValue, type FieldValueInput } from "@tablecore/schema";
import { z } from "zod";

import { type Sql, sql, type SqlValue } from "./sqlite.ts";

export const storageClass = z.enum(["integer", "real", "text", "blob"]);

export type StorageClass = z.output<typeof storageClass>;

type Codec<T extends ColumnFieldType> = {
  storageClass: StorageClass;
  encode: z.ZodType<SqlValue, FieldValueInput<T>>;
  decode: z.ZodType<FieldValueInput<T>, SqlValue>;
  placeholder?: Sql;
};

export const codecs = {
  text: { storageClass: "text", encode: fieldValue.text, decode: z.string() },
  number: {
    storageClass: "real",
    encode: fieldValue.number,
    decode: z.number(),
    placeholder: sql`CAST(? AS REAL)`,
  },
  checkbox: {
    storageClass: "integer",
    encode: fieldValue.checkbox.transform((checked) => (checked ? 1 : 0)),
    decode: z.literal([0, 1]).transform((stored) => stored === 1),
  },
  date: { storageClass: "text", encode: fieldValue.date, decode: z.string() },
} satisfies { [T in ColumnFieldType]: Codec<T> };

export const placeholderOf = (fieldType: ColumnFieldType) => {
  const codec: Codec<ColumnFieldType> = codecs[fieldType];
  return codec.placeholder ?? sql`?`;
};
