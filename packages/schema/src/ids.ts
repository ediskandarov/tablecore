import { z } from "zod";

const id = z.int().positive();

export const tableId = id.brand<"TableId">();
export const fieldId = id.brand<"FieldId">();
export const recordId = id.brand<"RecordId">();
export const seq = id.brand<"Seq">();
export const revision = z.int().nonnegative().brand<"Revision">();

export type FieldId = z.output<typeof fieldId>;
export type RecordId = z.output<typeof recordId>;
export type Seq = z.output<typeof seq>;
export type Revision = z.output<typeof revision>;
