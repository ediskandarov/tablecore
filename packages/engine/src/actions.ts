import {
  type FieldId,
  fieldId,
  label,
  type Name,
  name,
  type RecordId,
  recordId,
  seq,
  type TableId,
  tableId,
  type Touch,
} from "@tablecore/schema";
import { z } from "zod";

export const storedValue = z.union([z.string(), z.number(), z.null()]);

export const storedValues = z.array(z.tuple([fieldId, storedValue]));

export type StoredValues = z.output<typeof storedValues>;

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
    version: seq,
    values: storedValues,
  }),
  z.strictObject({ type: z.literal("deleteRecord"), tableId, recordId }),
  z.strictObject({
    type: z.literal("insertRecord"),
    tableId,
    recordId,
    version: seq,
    values: storedValues,
  }),
]);

export type Action = z.output<typeof action>;

export type ActionOf<T extends Action["type"]> = Extract<Action, { type: T }>;

const recordActions = new Set<Action["type"]>(["writeValues", "deleteRecord", "insertRecord"]);

export const isSchemaAction = ({ type }: Action) => !recordActions.has(type);

export const touched = {
  table: (tableId: TableId, name?: Name): Touch[] => [
    { kind: "table", tableId },
    ...(name === undefined ? [] : [{ kind: "tableName", name } as const]),
  ],
  field: (tableId: TableId, fieldId: FieldId, name?: Name): Touch[] => [
    { kind: "field", tableId, fieldId },
    ...(name === undefined ? [] : [{ kind: "fieldName", tableId, name } as const]),
  ],
  record: (tableId: TableId, recordId: RecordId): Touch[] => [
    { kind: "record", tableId, recordId },
  ],
  values: (tableId: TableId, recordId: RecordId, values: StoredValues): Touch[] =>
    values.length === 0
      ? touched.record(tableId, recordId)
      : values.map(([fieldId]) => ({ kind: "value", tableId, recordId, fieldId })),
};

export type Requirement = Extract<Touch, { kind: "table" | "field" }>;

const keyOf = (touch: Touch) =>
  JSON.stringify(Object.entries(touch).toSorted(([a], [b]) => a.localeCompare(b)));

export const sameTouch = (a: Touch, b: Touch) => keyOf(a) === keyOf(b);

const sameRecord = (a: { tableId: TableId; recordId: RecordId }, b: typeof a) =>
  a.tableId === b.tableId && a.recordId === b.recordId;

export const overlaps = (need: Touch, touch: Touch) => {
  if (need.kind === "record" && touch.kind === "value") return sameRecord(need, touch);
  if (need.kind === "value" && touch.kind === "record") return sameRecord(need, touch);
  return sameTouch(need, touch);
};

export const inside = (container: Touch, touch: Touch) => {
  if (container.kind === "table") return "tableId" in touch && touch.tableId === container.tableId;
  if (container.kind === "field")
    return touch.kind === "value" && touch.fieldId === container.fieldId;
  return false;
};
