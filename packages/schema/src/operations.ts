import { z } from "zod";

import { fieldType } from "./fieldValue.ts";
import { label, name, nameTaken } from "./names.ts";

export const id = z.int().positive();

const field = z.strictObject({ name, label, fieldType });

const uniqueNames = (fields: { name: string }[], ctx: z.RefinementCtx) => {
  const seen = new Set<string>();
  for (const [index, { name }] of fields.entries()) {
    if (seen.has(name)) {
      ctx.addIssue(nameTaken([index, "name"], name, "Field of the Table"));
    }
    seen.add(name);
  }
};

export const createTable = z.strictObject({
  type: z.literal("createTable"),
  name,
  label,
  fields: z.array(field).superRefine(uniqueNames),
});

export const schemaOperation = z.discriminatedUnion("type", [createTable]);

export type SchemaOperation = z.infer<typeof schemaOperation>;

const values = z.record(name, z.unknown());

export const createRecord = z.strictObject({ type: z.literal("createRecord"), values });

export const updateRecord = z.strictObject({
  type: z.literal("updateRecord"),
  recordId: id,
  values,
});

export const recordOperation = z.discriminatedUnion("type", [createRecord, updateRecord]);

export type RecordOperation = z.infer<typeof recordOperation>;
