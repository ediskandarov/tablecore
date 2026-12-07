import assert from "node:assert/strict";

import { type FieldMetadata, type TableId, type TableMetadata } from "@tablecore/schema";

import { type Action, type RecordRef, type StoredValues, touched } from "./actions.ts";
import type { Entry } from "./entry.ts";
import { ConflictError } from "./errors.ts";
import type { Undoing } from "./handlings.ts";
import {
  firstGoneTarget,
  type Holding,
  holdingRecordsOf,
  isLinkField,
  linkValuesIn,
  storedLinks,
} from "./links.ts";
import { linkFieldsInto, listLinkFields, liveTable } from "./metadata.ts";
import type { Sqlite } from "./sqlite.ts";

const isRecord = (action: Action, { tableId, recordId }: RecordRef) =>
  "recordId" in action && action.tableId === tableId && action.recordId === recordId;

const wroteLink =
  ({ field }: Holding, holdingRecord: RecordRef) =>
  (action: Action) =>
    (action.type === "writeValues" &&
      isRecord(action, holdingRecord) &&
      action.values.some(([id]) => id === field.id)) ||
    (action.type === "deleteRecord" && isRecord(action, holdingRecord));

const removedTable = (tableId: TableId) => (action: Action) =>
  action.type === "restoreTable" && action.tableId === tableId;

const removed = (target: RecordRef) => (action: Action) =>
  (action.type === "insertRecord" && isRecord(action, target)) ||
  removedTable(target.tableId)(action);

const madeLive =
  ({ tableId, field }: Holding) =>
  (action: Action) =>
    (action.type === "deleteField" && action.fieldId === field.id) ||
    (action.type === "deleteTable" && action.tableId === tableId);

const blamed = (later: Entry[], matches: (action: Action) => boolean) => {
  const entry = later.find(({ inverse }) => inverse.some(matches));
  assert(entry !== undefined, "a later entry in effect is in the way of the undo");
  return entry.seq;
};

export type Ignored = (record: RecordRef) => boolean;

const noneIgnored: Ignored = () => false;

const holdingRecordsLinking = async (
  db: Sqlite,
  holding: Holding,
  target: RecordRef,
  ignored = noneIgnored,
) =>
  (await holdingRecordsOf(db, holding.field.id, target.recordId))
    .map((recordId): RecordRef => ({ tableId: holding.tableId, recordId }))
    .filter((holdingRecord) => !ignored(holdingRecord));

const liveHoldingsInto = async (db: Sqlite, tableId: TableId) =>
  (await listLinkFields(db)).flatMap(({ live, ...holding }) =>
    live && holding.field.targetTableId === tableId ? [holding] : [],
  );

export const linkedConflict = async (db: Sqlite, record: RecordRef, ignored: Ignored) => {
  const holdings = (await liveHoldingsInto(db, record.tableId)).toSorted(
    (a, b) => a.tableId - b.tableId || a.field.id - b.field.id,
  );
  for (const holding of holdings) {
    const [holdingRecord] = await holdingRecordsLinking(db, holding, record, ignored);
    if (holdingRecord === undefined) continue;
    return new ConflictError({
      reason: "linked",
      recordId: record.recordId,
      touched: touched.record(holdingRecord),
    });
  }
  return undefined;
};

export const holdingRecordConflict = async (
  { db, later }: Undoing,
  record: RecordRef,
  ignored: Ignored,
) => {
  for (const holding of await liveHoldingsInto(db, record.tableId)) {
    const [holdingRecord] = await holdingRecordsLinking(db, holding, record, ignored);
    if (holdingRecord === undefined) continue;
    const wrote = wroteLink(holding, holdingRecord);
    const madeHoldingLive = madeLive(holding);
    return new ConflictError({
      reason: "undo",
      seq: blamed(later, (action) => wrote(action) || madeHoldingLive(action)),
      touched: touched.record(holdingRecord),
    });
  }
  return undefined;
};

const goneRecordConflict = (
  later: Entry[],
  holding: Holding,
  holdingRecords: readonly RecordRef[],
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
  const enabler = later.find(({ inverse }) => inverse.some(madeLive(holding)));
  if (enabler !== undefined) {
    return new ConflictError({
      reason: "undo",
      seq: enabler.seq,
      touched: touched.field(holding.tableId, holding.field.id),
    });
  }
  for (const { seq, inverse } of later) {
    const broughtBack = holdingRecords.find((record) => inverse.some(wroteLink(holding, record)));
    if (broughtBack !== undefined) {
      return new ConflictError({ reason: "undo", seq, touched: touched.record(broughtBack) });
    }
  }
  assert.fail(`a later entry in effect is in the way of a Link to Record ${target.recordId}`);
};

export const goneTargetConflict = async (
  { db, later }: Undoing,
  record: RecordRef,
  values: StoredValues,
  restored: Ignored,
) => {
  for (const { field, value } of linkValuesIn(
    (await liveTable(db, record.tableId))?.fields ?? [],
    values,
  )) {
    const tableId = field.targetTableId;
    const gone = await firstGoneTarget(
      db,
      await liveTable(db, tableId),
      value.filter((recordId) => !restored({ tableId, recordId })),
    );
    if (gone === undefined) continue;
    return goneRecordConflict(later, { tableId: record.tableId, field }, [record], {
      tableId,
      recordId: gone.recordId,
    });
  }
  return undefined;
};

const restoredTargetConflict = async (undoing: Undoing, holding: Holding) => {
  const { db, later } = undoing;
  const tableId = holding.field.targetTableId;
  const target = await liveTable(db, tableId);
  if (target === undefined) {
    return new ConflictError({
      reason: "undo",
      seq: blamed(later, removedTable(tableId)),
      touched: touched.table(tableId),
    });
  }
  const linked = (await storedLinks(db, holding.field.id)).map(({ targetId }) => targetId);
  const gone = await firstGoneTarget(db, target, [...new Set(linked)]);
  if (gone === undefined) return undefined;
  const goneRecord = { tableId, recordId: gone.recordId };
  return goneRecordConflict(
    later,
    holding,
    await holdingRecordsLinking(db, holding, goneRecord),
    goneRecord,
  );
};

export const restoredLinksConflict = async (
  undoing: Undoing,
  tableId: TableId,
  fields: readonly FieldMetadata[],
) => {
  for (const field of fields.filter(isLinkField)) {
    const refused = await restoredTargetConflict(undoing, { tableId, field });
    if (refused !== undefined) return refused;
  }
  return undefined;
};

export const restoredTableConflict = (undoing: Undoing, table: TableMetadata) =>
  restoredLinksConflict(
    undoing,
    table.id,
    table.fields.filter((field) => !isLinkField(field) || field.targetTableId !== table.id),
  );

export const linkedTableConflict = async ({ db, later }: Undoing, tableId: TableId) => {
  const holdings = await linkFieldsInto(db, tableId);
  if (holdings.length === 0) return undefined;
  for (const { seq, inverse } of later) {
    const enabled = holdings.filter((holding) => inverse.some(madeLive(holding)));
    if (enabled.length > 0) {
      return new ConflictError({
        reason: "undo",
        seq,
        touched: enabled.flatMap(({ tableId: holdingTableId, field }) =>
          touched.field(holdingTableId, field.id),
        ),
      });
    }
  }
  assert.fail(`a later entry in effect made a Link Field into Table ${tableId} live`);
};
