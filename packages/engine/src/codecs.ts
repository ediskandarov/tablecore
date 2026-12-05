import { type FieldType, fieldValue } from "@tablecore/schema";
import { z } from "zod";

import type { SqlValue } from "./sqlite.ts";

export const storageClass = z.enum(["integer", "real", "text", "blob"]);

export type StorageClass = z.infer<typeof storageClass>;

type Codec = {
  storageClass: StorageClass;
  encode: z.ZodType<SqlValue>;
  decode: (stored: SqlValue) => unknown;
  placeholder?: string;
};

export const codecs = {
  text: { storageClass: "text", encode: fieldValue.text, decode: (stored) => stored },
  number: {
    storageClass: "real",
    encode: fieldValue.number,
    decode: (stored) => stored,
    placeholder: "CAST(? AS REAL)",
  },
  checkbox: {
    storageClass: "integer",
    encode: fieldValue.checkbox.transform((checked) => (checked ? 1 : 0)),
    decode: (stored) => stored === 1,
  },
  date: { storageClass: "text", encode: fieldValue.date, decode: (stored) => stored },
} satisfies Record<FieldType, Codec>;

export const placeholderOf = (fieldType: FieldType) => {
  const codec: Codec = codecs[fieldType];
  return codec.placeholder ?? "?";
};
