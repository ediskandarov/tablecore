import { z } from "zod";

import { fieldType } from "./fieldValue.ts";
import { type FieldId, fieldId, recordId, tableId } from "./ids.ts";
import { label, name, nameTaken } from "./names.ts";
import type { FieldShapes, TableId, ValuesOf } from "./records.ts";

export const field = z.strictObject({ name, label, fieldType });

export type FieldInput = z.input<typeof field>;

const uniqueNames = (fields: readonly { name: string }[], ctx: z.RefinementCtx) => {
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
  fields: z.array(field).superRefine(uniqueNames).readonly(),
});

export type CreateTableInput<F extends readonly FieldInput[] = readonly FieldInput[]> = Omit<
  z.input<typeof createTable>,
  "fields"
> & { readonly fields: F };

export const createTableResult = z.strictObject({ tableId, fieldIds: z.array(fieldId) });

export type CreateTableResult<F extends FieldShapes = FieldShapes> = Omit<
  z.output<typeof createTableResult>,
  "tableId"
> & { tableId: TableId<F> };

export const addField = z.strictObject({
  type: z.literal("addField"),
  tableId,
  name,
  label,
  fieldType,
});

export type AddFieldInput = Omit<z.input<typeof addField>, "tableId"> & {
  readonly tableId: TableId;
};

export const addFieldResult = z.strictObject({ fieldId });

export type AddFieldResult = z.output<typeof addFieldResult>;

const nameOrLabel = (op: { name?: unknown; label?: unknown }) =>
  op.name !== undefined || op.label !== undefined;

const needsNameOrLabel = "A rename needs a name or a label";

export const renameTable = z
  .strictObject({
    type: z.literal("renameTable"),
    tableId,
    name: name.optional(),
    label: label.optional(),
  })
  .refine(nameOrLabel, needsNameOrLabel);

export type RenameTableInput = Omit<z.input<typeof renameTable>, "tableId"> & {
  readonly tableId: TableId;
};

export const renameField = z
  .strictObject({
    type: z.literal("renameField"),
    fieldId,
    name: name.optional(),
    label: label.optional(),
  })
  .refine(nameOrLabel, needsNameOrLabel);

export type RenameFieldInput = Omit<z.input<typeof renameField>, "fieldId"> & {
  readonly fieldId: FieldId;
};

export const renameResult = z.strictObject({});

export type RenameResult = z.output<typeof renameResult>;

export const deleteTable = z.strictObject({ type: z.literal("deleteTable"), tableId });

export type DeleteTableInput = Omit<z.input<typeof deleteTable>, "tableId"> & {
  readonly tableId: TableId;
};

export const deleteTableResult = z.strictObject({});

export type DeleteTableResult = z.output<typeof deleteTableResult>;

export const deleteField = z.strictObject({ type: z.literal("deleteField"), fieldId });

export type DeleteFieldInput = Omit<z.input<typeof deleteField>, "fieldId"> & {
  readonly fieldId: FieldId;
};

export const deleteFieldResult = z.strictObject({});

export type DeleteFieldResult = z.output<typeof deleteFieldResult>;

export const schemaOperation = z.discriminatedUnion("type", [
  createTable,
  addField,
  renameTable,
  renameField,
  deleteTable,
  deleteField,
]);

export type SchemaOperation = z.output<typeof schemaOperation>;

const values = z.record(name, z.unknown());

export const createRecord = z.strictObject({ type: z.literal("createRecord"), values });

export const updateRecord = z.strictObject({
  type: z.literal("updateRecord"),
  recordId,
  values,
});

export type CreateRecordInput<F extends FieldShapes = FieldShapes> = Omit<
  z.input<typeof createRecord>,
  "values"
> & { readonly values: ValuesOf<F> };

export type UpdateRecordInput<F extends FieldShapes = FieldShapes> = Omit<
  z.input<typeof updateRecord>,
  "recordId" | "values"
> & { readonly recordId: z.output<typeof recordId>; readonly values: ValuesOf<F> };

export const createRecordResult = z.strictObject({ recordId });

export type CreateRecordResult = z.output<typeof createRecordResult>;

export const updateRecordResult = z.strictObject({});

export type UpdateRecordResult = z.output<typeof updateRecordResult>;

export const recordOperation = z.discriminatedUnion("type", [createRecord, updateRecord]);

export type RecordOperation = z.output<typeof recordOperation>;
