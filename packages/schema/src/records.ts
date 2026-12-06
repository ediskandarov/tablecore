import { z } from "zod";

import { type FieldType, recordValue } from "./fieldValue.ts";
import { type RecordId, recordId, type tableId } from "./ids.ts";
import { type Timestamp, timestamp } from "./time.ts";
import { type Version, version } from "./version.ts";

export type FieldShape = { readonly name: string; readonly fieldType: FieldType };

export type FieldShapes = readonly FieldShape[];

declare const fieldsOfTable: unique symbol;

export type TableId<F extends FieldShapes = FieldShapes> = z.output<typeof tableId> & {
  readonly [fieldsOfTable]?: F;
};

type ValuesShape<F extends FieldShapes> = {
  [S in F[number] as S["name"]]: (typeof recordValue)[S["fieldType"]];
};

export type ValuesSchema<F extends FieldShapes = FieldShapes> = z.ZodObject<
  ValuesShape<F>,
  z.core.$strict
>;

export const valuesSchemaOf = <const F extends FieldShapes>(fields: F) =>
  z.strictObject(
    Object.fromEntries(fields.map((f) => [f.name, recordValue[f.fieldType]])),
  ) as ValuesSchema<F>;

export const recordSchemaOf = <const F extends FieldShapes>(fields: F) =>
  valuesSchemaOf(fields).extend({
    id: recordId,
    version,
    created_at: timestamp,
    updated_at: timestamp,
  });

export type RecordSchema<F extends FieldShapes = FieldShapes> = ReturnType<
  typeof recordSchemaOf<F>
>;

type Flat<T> = { [K in keyof T]: T[K] } & {};

export type RecordOf<F extends FieldShapes = FieldShapes> = Flat<
  { id: RecordId; version: Version; created_at: Timestamp; updated_at: Timestamp } & z.output<
    ValuesSchema<F>
  >
>;

export type ValuesOf<F extends FieldShapes = FieldShapes> = Partial<z.input<ValuesSchema<F>>>;
