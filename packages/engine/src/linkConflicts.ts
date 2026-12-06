import assert from "node:assert/strict";

import {
  type FieldId,
  type FieldMetadata,
  recordId,
  type TableId,
  type TableMetadata,
} from "@tablecore/schema";

import { type Action, type RecordRef, type StoredValues, touched } from "./actions.ts";
import type { Entry } from "./entry.ts";
import { ConflictError } from "./errors.ts";
import type { Undoing } from "./handlings.ts";
import { holdersOf, isLinkField, type LinkOwner, missingTargets, storedLinks } from "./links.ts";
import { linkFieldsInto, listLinkFields, liveTable } from "./metadata.ts";

const isRecord = (action: Action, { tableId, recordId }: RecordRef) =>
  "recordId" in action && action.tableId === tableId && action.recordId === recordId;

const wroteLink = (holder: RecordRef, fieldId: FieldId) => (action: Action) =>
  (action.type === "writeValues" &&
    isRecord(action, holder) &&
    action.values.some(([id]) => id === fieldId)) ||
  (action.type === "deleteRecord" && isRecord(action, holder));

const removedTable = (tableId: TableId) => (action: Action) =>
  action.type === "restoreTable" && action.tableId === tableId;

const removed = (target: RecordRef) => (action: Action) =>
  (action.type === "insertRecord" && isRecord(action, target)) ||
  removedTable(target.tableId)(action);

const madeLive =
  ({ tableId, field }: LinkOwner) =>
  (action: Action) =>
    (action.type === "deleteField" && action.fieldId === field.id) ||
    (action.type === "deleteTable" && action.tableId === tableId);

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
    const madeLinkLive = madeLive({ tableId, field });
    return new ConflictError({
      reason: "undo",
      seq: blamed(later, (action) => wroteLink(holder, field.id)(action) || madeLinkLive(action)),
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

const goneLinkConflict = (
  { db, later }: Undoing,
  { tableId, field }: LinkOwner,
  target: RecordRef,
) => {
  const remover = later.find(({ inverse }) => inverse.some(removed(target)));
  if (remover !== undefined) {
    return new ConflictError({
      reason: "undo",
      seq: remover.seq,
      touched: touched.record(target),
    });
  }
  const holders = holdersOf(db, field.id, target.recordId).map((id) => ({ tableId, recordId: id }));
  for (const { seq, inverse } of later) {
    const holder = holders.find((record) => inverse.some(wroteLink(record, field.id)));
    if (holder !== undefined) {
      return new ConflictError({ reason: "undo", seq, touched: touched.record(holder) });
    }
  }
  assert.fail(`a later entry in effect brought back a Link to Record ${target.recordId}`);
};

const restoredTargetConflict = (undoing: Undoing, owner: LinkOwner) => {
  const { db, later } = undoing;
  const { field } = owner;
  const tableId = field.targetTableId;
  const target = liveTable(db, tableId);
  if (target === undefined) {
    return new ConflictError({
      reason: "undo",
      seq: blamed(later, removedTable(tableId)),
      touched: touched.table(tableId),
    });
  }
  const linked = storedLinks(db, field.id).map(({ targetId }) => recordId.parse(targetId));
  const [gone] = missingTargets(db, target, [...new Set(linked)]);
  if (gone === undefined) return undefined;
  return goneLinkConflict(undoing, owner, { tableId, recordId: gone });
};

const restoredLinksConflict = (
  undoing: Undoing,
  tableId: TableId,
  fields: readonly FieldMetadata[],
) => {
  for (const field of fields.filter(isLinkField)) {
    const refused = restoredTargetConflict(undoing, { tableId, field });
    if (refused !== undefined) return refused;
  }
  return undefined;
};

export const restoredFieldConflict = (undoing: Undoing, tableId: TableId, field: FieldMetadata) =>
  restoredLinksConflict(undoing, tableId, [field]);

export const restoredTableConflict = (undoing: Undoing, table: TableMetadata) =>
  restoredLinksConflict(
    undoing,
    table.id,
    table.fields.filter((field) => !isLinkField(field) || field.targetTableId !== table.id),
  );

export const linkedTableConflict = ({ db, later }: Undoing, tableId: TableId) => {
  const linking = linkFieldsInto(db, tableId);
  if (linking.length === 0) return undefined;
  for (const { seq, inverse } of later) {
    const enabled = linking.filter((owner) => inverse.some(madeLive(owner)));
    if (enabled.length > 0) {
      return new ConflictError({
        reason: "undo",
        seq,
        touched: enabled.flatMap(({ tableId: holder, field }) => touched.field(holder, field.id)),
      });
    }
  }
  assert.fail(`a later entry in effect made a Link Field into Table ${tableId} live`);
};
