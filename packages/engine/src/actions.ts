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
    expectedVersion: seq,
    version: seq,
    values: storedValues,
  }),
  z.strictObject({ type: z.literal("deleteRecord"), tableId, recordId, expectedVersion: seq }),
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
  record: (tableId: TableId, recordId: RecordId): Touch => ({ kind: "record", tableId, recordId }),
};

export type Requirement = Extract<Touch, { kind: "table" | "field" }>;

const keyOf = (touch: Touch) =>
  JSON.stringify(Object.entries(touch).toSorted(([a], [b]) => a.localeCompare(b)));

export const sameTouch = (a: Touch, b: Touch) => keyOf(a) === keyOf(b);

export const inside = (container: Touch, touch: Touch) =>
  container.kind === "table" && "tableId" in touch && touch.tableId === container.tableId;
