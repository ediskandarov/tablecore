import { z } from "zod";

export const fieldType = z.enum(["text", "checkbox", "date"]);

export type FieldType = z.infer<typeof fieldType>;

export const fieldValue = {
  text: z.string().refine((value) => value.isWellFormed(), "Text must not contain lone surrogates"),
  checkbox: z.boolean(),
  date: z.iso
    .date({ error: "Date must be a real calendar day as YYYY-MM-DD", abort: true })
    .refine((value) => !value.startsWith("0000-"), "Date year must be 0001–9999"),
} satisfies Record<FieldType, z.ZodType>;

export type Value = z.output<(typeof fieldValue)[FieldType]> | null;
