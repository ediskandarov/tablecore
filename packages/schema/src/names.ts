import { z } from "zod";

import { tableId } from "./ids.ts";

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

export type Name = z.output<typeof name>;

export const takenName = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("table"), name }),
  z.strictObject({ kind: z.literal("field"), name, tableId }),
]);

export type TakenName = z.output<typeof takenName>;

const owners = { table: "Table", field: "Field of the Table" } as const;

export const takenNameMessage = (kind: TakenName["kind"]) =>
  `This Name is already used by another ${owners[kind]}`;

export const nameTaken = (path: PropertyKey[], input: string, kind: TakenName["kind"]) =>
  ({
    code: "custom",
    path,
    message: takenNameMessage(kind),
    input,
  }) satisfies z.core.$ZodIssueCustom;
