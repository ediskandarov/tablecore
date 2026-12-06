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
  checkedOnRead?: false;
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
  url: { storageClass: "text", encode: fieldValue.url, decode: z.string(), checkedOnRead: false },
  email: {
    storageClass: "text",
    encode: fieldValue.email,
    decode: z.string(),
    checkedOnRead: false,
  },
} satisfies { [T in ColumnFieldType]: Codec<T> };

export const placeholderOf = (fieldType: ColumnFieldType) => {
  const codec: Codec<ColumnFieldType> = codecs[fieldType];
  return codec.placeholder ?? sql`?`;
};

export const isCheckedOnRead = (fieldType: ColumnFieldType) => {
  const codec: Codec<ColumnFieldType> = codecs[fieldType];
  return codec.checkedOnRead ?? true;
};
