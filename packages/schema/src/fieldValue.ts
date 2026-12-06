import { z } from "zod";

import { recordId } from "./ids.ts";

export const fieldType = z.enum(["text", "number", "checkbox", "date", "link", "url", "email"]);

export type FieldType = z.output<typeof fieldType>;

export const columnFieldType = fieldType.exclude(["link"]);

export type ColumnFieldType = z.output<typeof columnFieldType>;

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

export const urlLimit = 2048;

const webLink = z.url({
  protocol: z.regexes.httpProtocol,
  error: "Url must be an http or https link",
  abort: true,
});

const writtenAuthority = /^https?:\/\/(?<authority>[^/?#]*)/i;

const hasHostWithoutCredentials = (value: string, ctx: z.RefinementCtx) => {
  const authority = writtenAuthority.exec(value)?.groups?.["authority"] ?? "";
  const message = authority.includes("@")
    ? "Url must not hold a username or password before the host"
    : authority === ""
      ? "Url must have a host"
      : undefined;
  if (message !== undefined) ctx.addIssue({ code: "custom", message, input: value });
};

const url = z
  .string()
  .max(urlLimit, { error: `Url must be at most ${urlLimit} characters`, abort: true })
  .refine((value) => value.isWellFormed(), {
    error: "Url must not contain lone surrogates",
    abort: true,
  })
  .refine((value) => !/[\s\p{Cc}]/u.test(value), {
    error: "Url must not contain whitespace or a control character",
    abort: true,
  })
  .pipe(webLink)
  .superRefine(hasHostWithoutCredentials)
  .brand<"Url">();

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
    .refine((value) => !value.startsWith("0000-"), "Date year must be 0001–9999")
    .brand<"CalendarDate">(),
  link: z.array(recordId).superRefine(noDuplicates),
  url,
  email: z.email().brand<"Email">(),
} satisfies Record<FieldType, z.ZodType>;

export const recordValue = {
  text: fieldValue.text.nullable(),
  number: fieldValue.number.nullable(),
  checkbox: fieldValue.checkbox.nullable(),
  date: fieldValue.date.nullable(),
  link: fieldValue.link.nullable().transform((ids) => ids ?? []),
  url: fieldValue.url.nullable(),
  email: fieldValue.email.nullable(),
} satisfies Record<FieldType, z.ZodType>;

export type FieldValue<T extends FieldType = FieldType> = z.output<(typeof fieldValue)[T]>;

export type FieldValueInput<T extends FieldType = FieldType> = z.input<(typeof fieldValue)[T]>;

export type Url = FieldValue<"url">;

export type Email = FieldValue<"email">;

export type CalendarDate = FieldValue<"date">;
