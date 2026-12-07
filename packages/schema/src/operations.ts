import { z } from "zod";

import { columnFieldType } from "./fieldValue.ts";
import { type FieldId, fieldId, recordId, type Seq, seq, tableId } from "./ids.ts";
import { label, name, nameTaken } from "./names.ts";
import type { FieldShapes, TableId, ValuesOf } from "./records.ts";
import { type Revision, revision } from "./revision.ts";
import { type Version, version } from "./version.ts";

type With<I, T extends object> = I extends unknown
  ? Omit<I, keyof T & keyof I> & Readonly<Pick<T, keyof T & keyof I>>
  : never;

type InputWith<S extends z.ZodType, T extends object> = With<z.input<S>, T>;

const columnField = { name, label, fieldType: columnFieldType };

const linkField = { name, label, fieldType: z.literal("link"), targetTableId: tableId };

export const field = z.discriminatedUnion("fieldType", [
  z.strictObject(columnField),
  z.strictObject(linkField),
]);

export type FieldInput = InputWith<typeof field, { targetTableId: TableId }>;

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

export type CreateTableInput<F extends readonly FieldInput[] = readonly FieldInput[]> = InputWith<
  typeof createTable,
  { fields: F }
>;

export const createTableResult = z.strictObject({ tableId, fieldIds: z.array(fieldId) });

export type CreateTableResult<F extends FieldShapes = FieldShapes> = Omit<
  z.output<typeof createTableResult>,
  "tableId"
> & { tableId: TableId<F> };

const addingField = { type: z.literal("addField"), tableId };

export const addField = z.discriminatedUnion("fieldType", [
  z.strictObject({ ...addingField, ...columnField }),
  z.strictObject({ ...addingField, ...linkField }),
]);

export type AddFieldInput = InputWith<
  typeof addField,
  { tableId: TableId; targetTableId: TableId }
>;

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

export type RenameTableInput = InputWith<typeof renameTable, { tableId: TableId }>;

export const renameTableResult = z.strictObject({});

export type RenameTableResult = z.output<typeof renameTableResult>;

export const renameField = z
  .strictObject({
    type: z.literal("renameField"),
    fieldId,
    name: name.optional(),
    label: label.optional(),
  })
  .refine(nameOrLabel, needsNameOrLabel);

export type RenameFieldInput = InputWith<typeof renameField, { fieldId: FieldId }>;

export const renameFieldResult = z.strictObject({});

export type RenameFieldResult = z.output<typeof renameFieldResult>;

export const deleteTable = z.strictObject({ type: z.literal("deleteTable"), tableId });

export type DeleteTableInput = InputWith<typeof deleteTable, { tableId: TableId }>;

export const deleteTableResult = z.strictObject({});

export type DeleteTableResult = z.output<typeof deleteTableResult>;

export const deleteField = z.strictObject({ type: z.literal("deleteField"), fieldId });

export type DeleteFieldInput = InputWith<typeof deleteField, { fieldId: FieldId }>;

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

export const batchOf = <S extends z.ZodType>(operation: S) =>
  z.strictObject({
    type: z.literal("batch"),
    operations: z.array(operation).min(1).readonly(),
  });

export type SchemaOperationInput =
  | CreateTableInput
  | AddFieldInput
  | RenameTableInput
  | RenameFieldInput
  | DeleteTableInput
  | DeleteFieldInput;

type SchemaResults = {
  addField: AddFieldResult;
  renameTable: RenameTableResult;
  renameField: RenameFieldResult;
  deleteTable: DeleteTableResult;
  deleteField: DeleteFieldResult;
};

export type SchemaResultOf<Op> = Op extends {
  readonly type: "createTable";
  readonly fields: infer F extends FieldShapes;
}
  ? CreateTableResult<F>
  : Op extends { readonly type: infer T extends keyof SchemaResults }
    ? SchemaResults[T]
    : never;

type NonEmpty<T> = readonly [T, ...T[]];

export type BatchInput<Ops extends NonEmpty<unknown>> = InputWith<
  ReturnType<typeof batchOf>,
  { operations: Ops }
>;

export type SchemaBatchInput<Ops extends NonEmpty<SchemaOperationInput>> = BatchInput<Ops>;

export type SchemaBatchResult<Ops extends readonly unknown[]> = {
  -readonly [K in keyof Ops]: SchemaResultOf<Ops[K]>;
};

const values = z.record(name, z.unknown());

export const createRecord = z.strictObject({ type: z.literal("createRecord"), values });

export const updateRecord = z.strictObject({
  type: z.literal("updateRecord"),
  recordId,
  expectedVersion: version,
  values,
});

export type CreateRecordInput<F extends FieldShapes = FieldShapes> = InputWith<
  typeof createRecord,
  { values: ValuesOf<F> }
>;

export type UpdateRecordInput<F extends FieldShapes = FieldShapes> = InputWith<
  typeof updateRecord,
  { recordId: z.output<typeof recordId>; expectedVersion: Version; values: ValuesOf<F> }
>;

export const deleteRecord = z.strictObject({
  type: z.literal("deleteRecord"),
  recordId,
  expectedVersion: version,
});

export type DeleteRecordInput = InputWith<
  typeof deleteRecord,
  { recordId: z.output<typeof recordId>; expectedVersion: Version }
>;

export const createRecordResult = z.strictObject({ recordId, version });

export type CreateRecordResult = z.output<typeof createRecordResult>;

export const updateRecordResult = z.strictObject({ version });

export type UpdateRecordResult = z.output<typeof updateRecordResult>;

export const deleteRecordResult = z.strictObject({});

export type DeleteRecordResult = z.output<typeof deleteRecordResult>;

export const recordOperation = z.discriminatedUnion("type", [
  createRecord,
  updateRecord,
  deleteRecord,
]);

export type RecordOperation = z.output<typeof recordOperation>;

export type RecordOperationInput<F extends FieldShapes = FieldShapes> =
  CreateRecordInput<F> | UpdateRecordInput<F> | DeleteRecordInput;

type RecordResults = {
  createRecord: CreateRecordResult;
  updateRecord: UpdateRecordResult;
  deleteRecord: DeleteRecordResult;
};

export type RecordResultOf<Op> = Op extends { readonly type: infer T extends keyof RecordResults }
  ? RecordResults[T]
  : never;

export type RecordBatchInput<
  F extends FieldShapes,
  Ops extends NonEmpty<RecordOperationInput<F>>,
> = BatchInput<Ops>;

export type RecordBatchResult<Ops extends readonly unknown[]> = {
  -readonly [K in keyof Ops]: RecordResultOf<Ops[K]>;
};

export const undo = z.strictObject({ type: z.literal("undo"), seq });

export type UndoInput = InputWith<typeof undo, { seq: Seq }>;

export const undoResult = z.strictObject({});

export type UndoResult = z.output<typeof undoResult>;

export const pruneOptions = z.strictObject({ keepLast: z.int().nonnegative() });

export type PruneOptions = z.input<typeof pruneOptions>;

export const applyOptions = z.strictObject({ expectedRevision: revision.optional() });

export type ApplyOptions = InputWith<typeof applyOptions, { expectedRevision?: Revision }>;

type WithResult<S extends z.ZodType, R> = {
  [K in keyof z.output<S>]: K extends "result" ? R : z.output<S>[K];
};

export const applied = z.strictObject({ seq, result: z.unknown() });

export type Applied<R> = WithResult<typeof applied, R>;

export const revised = applied.extend({ revision });

export type Revised<R> = WithResult<typeof revised, R>;
