import { z } from "zod";

export const fieldType = z.enum(["text", "number", "checkbox", "date"]);

export type FieldType = z.output<typeof fieldType>;

export const fieldValue = {
  text: z.string().refine((value) => value.isWellFormed(), "Text must not contain lone surrogates"),
  number: z
    .number()
    .min(-Number.MAX_SAFE_INTEGER)
    .max(Number.MAX_SAFE_INTEGER)
    .transform((value) => value + 0),
  checkbox: z.boolean(),
  date: z.iso
    .date({ error: "Date must be a real calendar day as YYYY-MM-DD", abort: true })
    .refine((value) => !value.startsWith("0000-"), "Date year must be 0001–9999"),
} satisfies Record<FieldType, z.ZodType>;

export type FieldValue<T extends FieldType = FieldType> = z.output<(typeof fieldValue)[T]>;

export type FieldValueInput<T extends FieldType = FieldType> = z.input<(typeof fieldValue)[T]>;
