import { z } from "zod";

export const fieldType = z.enum(["text", "number", "checkbox", "date", "link"]);

export type FieldType = z.output<typeof fieldType>;

export const columnFieldType = fieldType.exclude(["link"]);

export type ColumnFieldType = z.output<typeof columnFieldType>;

const linkedRecordId = z.int().positive().brand<"RecordId", "inout">();

const noDuplicates = (ids: readonly number[], ctx: z.RefinementCtx) => {
  for (const [index, id] of ids.entries()) {
    if (ids.indexOf(id) !== index) {
      ctx.addIssue({
        code: "custom",
        path: [index],
        message: "A Link holds each Record once",
        input: id,
      });
    }
  }
};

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
  link: z.array(linkedRecordId).superRefine(noDuplicates),
} satisfies Record<FieldType, z.ZodType>;

export const recordValue = {
  text: fieldValue.text.nullable(),
  number: fieldValue.number.nullable(),
  checkbox: fieldValue.checkbox.nullable(),
  date: fieldValue.date.nullable(),
  link: fieldValue.link.nullable().transform((ids) => ids ?? []),
} satisfies Record<FieldType, z.ZodType>;

export type FieldValue<T extends FieldType = FieldType> = z.output<(typeof fieldValue)[T]>;

export type FieldValueInput<T extends FieldType = FieldType> = z.input<(typeof fieldValue)[T]>;
