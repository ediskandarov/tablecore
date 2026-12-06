import { z } from "zod";

export const engineColumn = {
  id: "id",
  version: "version",
  createdAt: "created_at",
  updatedAt: "updated_at",
} as const;

export const engineColumns = [
  engineColumn.id,
  engineColumn.version,
  engineColumn.createdAt,
  engineColumn.updatedAt,
] as const;

export type EngineColumn = (typeof engineColumns)[number];

export const isEngineColumn = (value: string): value is EngineColumn =>
  engineColumns.some((column) => column === value);

const reserved = (value: string) => isEngineColumn(value) || value.startsWith("sqlite_");

export const name = z
  .string()
  .max(64)
  .regex(
    /^[a-z][a-z0-9_]*$/,
    "A Name is lowercase ASCII letters, digits and _, starting with a letter",
  )
  .refine((value) => !reserved(value), "This Name is reserved")
  .brand<"Name">();

export const label = z
  .string()
  .refine((value) => value.isWellFormed(), "A Label must not contain lone surrogates")
  .refine((value) => value.trim() !== "", "A Label must not be empty or whitespace-only")
  .refine((value) => [...value].length <= 255, "A Label is at most 255 characters")
  .refine((value) => !/\p{Cc}/u.test(value), "A Label must not contain control characters");

export const nameTaken = (
  path: PropertyKey[],
  input: string,
  owner: "Table" | "Field of the Table",
) =>
  ({
    code: "custom",
    path,
    message: `This Name is already used by another ${owner}`,
    input,
  }) satisfies z.core.$ZodIssueCustom;

export type Name = z.output<typeof name>;
