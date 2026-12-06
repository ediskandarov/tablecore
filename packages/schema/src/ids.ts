import { z } from "zod";

const id = z.int().positive();

export const tableId = id.brand<"TableId">();
export const fieldId = id.brand<"FieldId">();
export const recordId = id.brand<"RecordId", "inout">();
export const seq = id.brand<"Seq">();

export type FieldId = z.output<typeof fieldId>;
export type RecordId = z.output<typeof recordId>;
export type Seq = z.output<typeof seq>;
