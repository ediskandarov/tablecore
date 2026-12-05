import { z } from "zod";

export const fieldType = z.enum(["text", "number", "checkbox"]);

export type FieldType = z.infer<typeof fieldType>;

export const fieldValue = {
  text: z.string().refine((value) => value.isWellFormed(), "Text must not contain lone surrogates"),
  number: z
    .number()
    .min(-Number.MAX_SAFE_INTEGER)
    .max(Number.MAX_SAFE_INTEGER)
    .transform((value) => value + 0),
  checkbox: z.boolean(),
} satisfies Record<FieldType, z.ZodType>;

export type Value = z.output<(typeof fieldValue)[FieldType]> | null;
