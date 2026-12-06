import assert from "node:assert/strict";

import type { Seq, TableId, Touch, Version } from "@tablecore/schema";

import {
  type Action,
  type ActionOf,
  keyOf,
  type RecordRef,
  type Requirement,
  touched,
} from "./actions.ts";
import type { Entry } from "./entry.ts";
import { ConflictError } from "./errors.ts";
import {
  goneTargetConflict,
  holdingRecordConflict,
  linkedTableConflict,
  restoredLinksConflict,
  restoredTableConflict,
} from "./linkConflicts.ts";
import { findDeletedField, findDeletedTable, findTable } from "./metadata.ts";
import {
  deleteRow,
  findVersion,
  insertRow,
  markWritten,
  recordsChangedAfter,
  replaceValues,
  updatedAtOf,
} from "./records.ts";
import {
  deleteField,
  deleteTable,
  renameField,
  renameTable,
  restoreField,
  restoreTable,
} from "./schemaOperations.ts";
import type { Sqlite } from "./sqlite.ts";

export type Undoing = { db: Sqlite; target: Entry; later: Entry[] };

type CommonHandling<T extends Action["type"]> = {
  requirements: (action: ActionOf<T>) => Requirement[];
  conflict: (undoing: Undoing, action: ActionOf<T>) => ConflictError | undefined;
  run: (db: Sqlite, undoSeq: Seq, action: ActionOf<T>) => Action;
};

type SchemaHandling<T extends Action["type"]> = CommonHandling<T> & {
  kind: "schema";
  touches: (action: ActionOf<T>) => Touch[];
  covers: boolean;
};

type RecordHandling<T extends Action["type"]> = CommonHandling<T> & {
  kind: "record";
  record: (action: ActionOf<T>) => RecordRef;
};

type Handling<T extends Action["type"]> = SchemaHandling<T> | RecordHandling<T>;

const none = (): Requirement[] => [];

const noConflict = () => undefined;

const itsTable = ({ tableId }: { tableId: TableId }): Requirement[] => [{ kind: "table", tableId }];

const itsRecord = ({ tableId, recordId }: RecordRef): RecordRef => ({ tableId, recordId });

const recordConflict = (
  { db, later }: Undoing,
  action: RecordRef,
  expected: Version | undefined,
) => {
  const record = itsRecord(action);
  if (findVersion(db, findTable(db, record.tableId), record.recordId) === expected)
    return undefined;
  const changer = later.find(({ inverse }) => inverse.some(changes(record)));
  assert(changer !== undefined, `a later entry in effect changed Record ${record.recordId}`);
  return new ConflictError({ reason: "undo", seq: changer.seq, touched: touched.record(record) });
};

const containerConflict = ({ db, target }: Undoing, tableId: TableId) => {
  const changed = recordsChangedAfter(db, findTable(db, tableId), target.seq);
  const latest = changed.toSorted((a, b) => b.version - a.version)[0]?.version;
  if (latest === undefined) return undefined;
  return new ConflictError({
    reason: "undo",
    seq: latest,
    touched: changed
      .filter(({ version }) => version === latest)
      .flatMap(({ recordId }) => touched.record({ tableId, recordId })),
  });
};

const handlings: { [T in Action["type"]]: Handling<T> } = {
  deleteTable: {
    kind: "schema",
    touches: ({ tableId }) => touched.table(tableId),
    covers: true,
    requirements: none,
    conflict: (undoing, { tableId }) =>
      linkedTableConflict(undoing, tableId) ?? containerConflict(undoing, tableId),
    run: (db, undoSeq, { tableId }) => deleteTable(db, undoSeq, tableId).change.inverse,
  },
  restoreTable: {
    kind: "schema",
    touches: ({ tableId, name }) => touched.table(tableId, name),
    covers: false,
    requirements: none,
    conflict: (undoing, { tableId }) =>
      restoredTableConflict(undoing, findDeletedTable(undoing.db, tableId)),
    run: (db, _, { tableId }) => restoreTable(db, tableId).change.inverse,
  },
  renameTable: {
    kind: "schema",
    touches: ({ tableId, name }) => touched.table(tableId, name),
    covers: false,
    requirements: none,
    conflict: noConflict,
    run: (db, _, action) => renameTable(db, action).change.inverse,
  },
  deleteField: {
    kind: "schema",
    touches: ({ tableId, fieldId }) => touched.field(tableId, fieldId),
    covers: false,
    requirements: itsTable,
    conflict: (undoing, { tableId }) => containerConflict(undoing, tableId),
    run: (db, undoSeq, { fieldId }) => deleteField(db, undoSeq, fieldId).change.inverse,
  },
  restoreField: {
    kind: "schema",
    touches: ({ tableId, fieldId, name }) => touched.field(tableId, fieldId, name),
    covers: false,
    requirements: itsTable,
    conflict: (undoing, { tableId, fieldId }) =>
      restoredLinksConflict(undoing, tableId, [findDeletedField(undoing.db, tableId, fieldId)]),
    run: (db, _, { tableId, fieldId }) => restoreField(db, tableId, fieldId).change.inverse,
  },
  renameField: {
    kind: "schema",
    touches: ({ tableId, fieldId, name }) => touched.field(tableId, fieldId, name),
    covers: false,
    requirements: itsTable,
    conflict: noConflict,
    run: (db, _, action) => renameField(db, action).change.inverse,
  },
  writeValues: {
    kind: "record",
    record: itsRecord,
    requirements: ({ tableId, values }) => [
      { kind: "table", tableId },
      ...values.map(([fieldId]): Requirement => ({ kind: "field", tableId, fieldId })),
    ],
    conflict: (undoing, action) =>
      recordConflict(undoing, action, action.expectedVersion) ??
      goneTargetConflict(undoing, action, action.values),
    run: (db, _, action) => {
      const table = findTable(db, action.tableId);
      const updatedAt = updatedAtOf(db, table, action.recordId);
      const values = replaceValues(db, table, action.recordId, action.values);
      markWritten(db, table, action.recordId, action.version, action.updatedAt);
      return {
        ...action,
        expectedVersion: action.version,
        version: action.expectedVersion,
        updatedAt,
        values,
      };
    },
  },
  deleteRecord: {
    kind: "record",
    record: itsRecord,
    requirements: itsTable,
    conflict: (undoing, action) =>
      recordConflict(undoing, action, action.expectedVersion) ??
      holdingRecordConflict(undoing, action),
    run: (db, _, { tableId, recordId }) => ({
      type: "insertRecord",
      tableId,
      recordId,
      ...deleteRow(db, findTable(db, tableId), recordId),
    }),
  },
  insertRecord: {
    kind: "record",
    record: itsRecord,
    requirements: itsTable,
    conflict: (undoing, action) =>
      recordConflict(undoing, action, undefined) ??
      goneTargetConflict(undoing, action, action.values),
    run: (db, _, { tableId, recordId, version, createdAt, updatedAt, values }) => {
      insertRow(db, findTable(db, tableId), recordId, version, { createdAt, updatedAt }, values);
      return { type: "deleteRecord", tableId, recordId, expectedVersion: version };
    },
  },
};

export const handlingOf = <T extends Action["type"]>(action: ActionOf<T>): Handling<T> =>
  handlings[action.type];

export const isSchemaAction = (action: Action) => handlingOf(action).kind === "schema";

export const changedRecord = (action: Action): RecordRef | undefined => {
  const handling = handlingOf(action);
  return handling.kind === "record" ? handling.record(action) : undefined;
};

const changes = (record: RecordRef) => (action: Action) => {
  const changed = changedRecord(action);
  return changed !== undefined && keyOf(changed) === keyOf(record);
};
