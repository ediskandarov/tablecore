import {
  type FieldId,
  fieldId,
  label,
  type Name,
  name,
  type RecordId,
  recordId,
  type TableId,
  tableId,
  timestamp,
  type Touch,
  version,
} from "@tablecore/schema";
import { z } from "zod";

export const storedValue = z.union([z.string(), z.number(), z.null(), z.array(recordId)]);

export type StoredValue = z.output<typeof storedValue>;

export const storedValues = z.array(z.tuple([fieldId, storedValue]));

export type StoredValues = z.output<typeof storedValues>;

export const recordTimes = z.strictObject({ createdAt: timestamp, updatedAt: timestamp });

export type RecordTimes = z.output<typeof recordTimes>;

export const action = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("deleteTable"), tableId }),
  z.strictObject({ type: z.literal("restoreTable"), tableId, name }),
  z.strictObject({ type: z.literal("renameTable"), tableId, name, label }),
  z.strictObject({ type: z.literal("deleteField"), tableId, fieldId }),
  z.strictObject({ type: z.literal("restoreField"), tableId, fieldId, name }),
  z.strictObject({ type: z.literal("renameField"), tableId, fieldId, name, label }),
  z.strictObject({
    type: z.literal("writeValues"),
    tableId,
    recordId,
    expectedVersion: version,
    version,
    updatedAt: timestamp,
    values: storedValues,
  }),
  z.strictObject({ type: z.literal("deleteRecord"), tableId, recordId, expectedVersion: version }),
  z.strictObject({
    type: z.literal("insertRecord"),
    tableId,
    recordId,
    version,
    ...recordTimes.shape,
    values: storedValues,
  }),
]);

export type Action = z.output<typeof action>;

export type ActionOf<T extends Action["type"]> = Extract<Action, { type: T }>;

export type SchemaChange = { inverse: Action; touches: Touch[] };

export type RecordChange = { inverse: Action };

export type Change = SchemaChange | RecordChange;

export type Changed<R, C extends Change = Change> = { result: R; change: C };

export type RecordRef = { tableId: TableId; recordId: RecordId };

export const touched = {
  table: (tableId: TableId, name?: Name): Touch[] => [
    { kind: "table", tableId },
    ...(name === undefined ? [] : [{ kind: "tableName", name } as const]),
  ],
  field: (tableId: TableId, fieldId: FieldId, name?: Name): Touch[] => [
    { kind: "field", tableId, fieldId },
    ...(name === undefined ? [] : [{ kind: "fieldName", tableId, name } as const]),
  ],
  record: ({ tableId, recordId }: RecordRef): Touch[] => [{ kind: "record", tableId, recordId }],
};

export type Requirement = Extract<Touch, { kind: "table" | "field" }>;

export const keyOf = (value: Touch | RecordRef) =>
  JSON.stringify(Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b)));

export const sameTouch = (a: Touch, b: Touch) => keyOf(a) === keyOf(b);

export const inside = (container: Touch, touch: Touch) =>
  container.kind === "table" && "tableId" in touch && touch.tableId === container.tableId;
