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
  z.strictObject({ type: z.literal("writeValues"), tableId, recordId, values: storedValues }),
  z.strictObject({ type: z.literal("deleteRecord"), tableId, recordId }),
  z.strictObject({ type: z.literal("insertRecord"), tableId, recordId, values: storedValues }),
]);

export type Action = z.output<typeof action>;

export type ActionOf<T extends Action["type"]> = Extract<Action, { type: T }>;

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
    values.map(([fieldId]) => ({ kind: "value", tableId, recordId, fieldId })),
};

export const touchesOf = (action: Action): Touch[] => {
  switch (action.type) {
    case "deleteTable":
      return touched.table(action.tableId);
    case "restoreTable":
    case "renameTable":
      return touched.table(action.tableId, action.name);
    case "deleteField":
      return touched.field(action.tableId, action.fieldId);
    case "restoreField":
    case "renameField":
      return touched.field(action.tableId, action.fieldId, action.name);
    case "writeValues":
      return touched.values(action.tableId, action.recordId, action.values);
    case "deleteRecord":
    case "insertRecord":
      return touched.record(action.tableId, action.recordId);
  }
};

export type Requirement = Extract<Touch, { kind: "table" | "field" }>;

export const requirementsOf = (action: Action): Requirement[] => {
  switch (action.type) {
    case "deleteTable":
    case "restoreTable":
    case "renameTable":
      return [];
    case "deleteField":
    case "restoreField":
    case "renameField":
    case "deleteRecord":
    case "insertRecord":
      return [{ kind: "table", tableId: action.tableId }];
    case "writeValues":
      return [
        { kind: "table", tableId: action.tableId },
        ...action.values.map(([fieldId]): Requirement => ({
          kind: "field",
          tableId: action.tableId,
          fieldId,
        })),
      ];
  }
};

const keyOf = (touch: Touch) =>
  JSON.stringify(Object.entries(touch).toSorted(([a], [b]) => a.localeCompare(b)));

export const sameTouch = (a: Touch, b: Touch) => keyOf(a) === keyOf(b);

const sameRecord = (a: { tableId: TableId; recordId: RecordId }, b: typeof a) =>
  a.tableId === b.tableId && a.recordId === b.recordId;

const overlaps = (need: Touch, touch: Touch) => {
  if (need.kind === "record" && touch.kind === "value") return sameRecord(need, touch);
  if (need.kind === "value" && touch.kind === "record") return sameRecord(need, touch);
  return sameTouch(need, touch);
};

const inside = (container: Touch, touch: Touch) => {
  if (container.kind === "table") return "tableId" in touch && touch.tableId === container.tableId;
  if (container.kind === "field")
    return touch.kind === "value" && touch.fieldId === container.fieldId;
  return false;
};

const removes = (action: Action) => action.type === "deleteTable" || action.type === "deleteField";

export const blockedBy = (action: Action) => (touch: Touch) =>
  touchesOf(action).some(
    (need) => overlaps(need, touch) || (removes(action) && inside(need, touch)),
  );
