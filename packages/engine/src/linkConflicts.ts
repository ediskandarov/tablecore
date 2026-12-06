import assert from "node:assert/strict";

import type { FieldId } from "@tablecore/schema";

import { type Action, type RecordRef, type StoredValues, touched } from "./actions.ts";
import type { Entry } from "./entry.ts";
import { ConflictError } from "./errors.ts";
import type { Undoing } from "./handlings.ts";
import { holdersOf, isLinkField, missingTargets } from "./links.ts";
import { listLinkFields, liveTable } from "./metadata.ts";

const isRecord = (action: Action, { tableId, recordId }: RecordRef) =>
  "recordId" in action && action.tableId === tableId && action.recordId === recordId;

const wroteLink = (holder: RecordRef, fieldId: FieldId) => (action: Action) =>
  (action.type === "writeValues" &&
    isRecord(action, holder) &&
    action.values.some(([id]) => id === fieldId)) ||
  (action.type === "deleteRecord" && isRecord(action, holder));

const removed = (target: RecordRef) => (action: Action) =>
  (action.type === "insertRecord" && isRecord(action, target)) ||
  (action.type === "restoreTable" && action.tableId === target.tableId);

const blamed = (later: Entry[], matches: (action: Action) => boolean) => {
  const entry = later.find(({ inverse }) => inverse.some(matches));
  assert(entry !== undefined, "a later entry in effect is in the way of the undo");
  return entry.seq;
};

export const linkHolderConflict = ({ db, later }: Undoing, record: RecordRef) => {
  for (const { tableId, field, live } of listLinkFields(db)) {
    if (!live || field.targetTableId !== record.tableId) continue;
    const [holderId] = holdersOf(db, field.id, record.recordId);
    if (holderId === undefined) continue;
    const holder = { tableId, recordId: holderId };
    return new ConflictError({
      reason: "undo",
      seq: blamed(later, wroteLink(holder, field.id)),
      touched: touched.record(holder),
    });
  }
  return undefined;
};

export const goneTargetConflict = (
  { db, later }: Undoing,
  record: RecordRef,
  values: StoredValues,
) => {
  const fields = liveTable(db, record.tableId)?.fields ?? [];
  for (const [fieldId, value] of values) {
    const field = fields.find(({ id }) => id === fieldId);
    if (field === undefined || !isLinkField(field) || !Array.isArray(value)) continue;
    const missing = missingTargets(db, liveTable(db, field.targetTableId), value);
    const gone = value.find((id) => missing.has(id));
    if (gone === undefined) continue;
    const target = { tableId: field.targetTableId, recordId: gone };
    return new ConflictError({
      reason: "undo",
      seq: blamed(later, removed(target)),
      touched: touched.record(target),
    });
  }
  return undefined;
};
