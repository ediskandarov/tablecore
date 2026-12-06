import { fieldId, recordId, tableId, type Touch } from "@tablecore/schema";
import { z } from "zod";

const storedValue = z.union([z.string(), z.number(), z.null()]);

export const storedValues = z.array(z.tuple([fieldId, storedValue]));

export type StoredValues = z.output<typeof storedValues>;

export const action = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("writeValues"), tableId, recordId, values: storedValues }),
  z.strictObject({ type: z.literal("deleteRecord"), tableId, recordId }),
  z.strictObject({ type: z.literal("insertRecord"), tableId, recordId, values: storedValues }),
]);

export type Action = z.output<typeof action>;

export type ActionOf<T extends Action["type"]> = Extract<Action, { type: T }>;

export const touchesOf = (action: Action): Touch[] => {
  switch (action.type) {
    case "writeValues":
      return action.values.map(([fieldId]) => ({
        kind: "value",
        tableId: action.tableId,
        recordId: action.recordId,
        fieldId,
      }));
    case "deleteRecord":
    case "insertRecord":
      return [{ kind: "record", tableId: action.tableId, recordId: action.recordId }];
  }
};

export type Requirement = Extract<Touch, { kind: "table" | "field" }>;

export const requirementsOf = (action: Action): Requirement[] => {
  switch (action.type) {
    case "writeValues":
      return [
        { kind: "table", tableId: action.tableId },
        ...action.values.map(([fieldId]): Requirement => ({
          kind: "field",
          tableId: action.tableId,
          fieldId,
        })),
      ];
    case "deleteRecord":
    case "insertRecord":
      return [{ kind: "table", tableId: action.tableId }];
  }
};

const keyOf = (touch: Touch) =>
  JSON.stringify(Object.entries(touch).toSorted(([a], [b]) => a.localeCompare(b)));

export const sameTouch = (a: Touch, b: Touch) => keyOf(a) === keyOf(b);

const sameRecord = (a: { tableId: number; recordId: number }, b: typeof a) =>
  a.tableId === b.tableId && a.recordId === b.recordId;

export const overlaps = (need: Touch, touched: Touch) => {
  if (need.kind === "record" && touched.kind === "value") return sameRecord(need, touched);
  if (need.kind === "value" && touched.kind === "record") return sameRecord(need, touched);
  return sameTouch(need, touched);
};
