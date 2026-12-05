import { z } from "zod";

import { fieldType } from "./fieldValue.ts";
import { label, name } from "./names.ts";

export const id = z.int().positive();

const field = z.strictObject({ name, label, fieldType });

const uniqueNames = (fields: { name: string }[], ctx: z.RefinementCtx) => {
  const seen = new Set<string>();
  for (const [index, { name }] of fields.entries()) {
    if (seen.has(name)) {
      ctx.addIssue({
        code: "custom",
        path: [index, "name"],
        message: "This Name is already used by another Field of the Table",
        input: name,
      });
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
