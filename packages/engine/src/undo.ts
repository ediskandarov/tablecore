import assert from "node:assert/strict";

import { type RecordId, type Seq, type TableId, type Touch, undoResult } from "@tablecore/schema";

import {
  type Action,
  type ActionOf,
  inside,
  type Requirement,
  sameTouch,
  touched,
} from "./actions.ts";
import { ConflictError, UnknownIdError } from "./errors.ts";
import { type Change, entriesBetween, type Entry, findEntry } from "./journal.ts";
import { findTable, isFieldLive, isTableLive } from "./metadata.ts";
import {
  deleteRow,
  findVersion,
  insertRow,
  recordsChangedAfter,
  replaceValues,
  setVersion,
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

const isLive = (db: Sqlite, requirement: Requirement) => {
  switch (requirement.kind) {
    case "table":
      return isTableLive(db, requirement.tableId);
    case "field":
      return isFieldLive(db, requirement.fieldId);
  }
};

const inEffect = (later: Entry[]) => {
  const ignored = new Set<Seq>();
  for (const { seq, undoes } of later) {
    if (ignored.has(seq) || undoes === null) continue;
    if (later.some((entry) => entry.seq === undoes)) ignored.add(seq).add(undoes);
  }
  return later.filter(({ seq }) => !ignored.has(seq));
};

type Undoing = { db: Sqlite; target: Entry; later: Entry[] };

type Handling<T extends Action["type"]> = {
  touches: (action: ActionOf<T>) => Touch[];
  requirements: (action: ActionOf<T>) => Requirement[];
  conflict: (undoing: Undoing, action: ActionOf<T>) => ConflictError | undefined;
  run: (db: Sqlite, undoSeq: Seq, action: ActionOf<T>) => Action;
};

const none = (): Requirement[] => [];

const noConflict = () => undefined;

const itsTable = ({ tableId }: { tableId: TableId }): Requirement[] => [{ kind: "table", tableId }];

const changesRecord = (tableId: TableId, recordId: RecordId) => (action: Action) =>
  "recordId" in action && action.tableId === tableId && action.recordId === recordId;

const recordConflict = (
  { db, later }: Undoing,
  { tableId, recordId }: { tableId: TableId; recordId: RecordId },
  version: Seq | undefined,
) => {
  if (findVersion(db, findTable(db, tableId), recordId) === version) return undefined;
  const changer = later.find(({ inverse }) => inverse.some(changesRecord(tableId, recordId)));
  assert(changer !== undefined, `a later entry in effect changed Record ${recordId}`);
  return new ConflictError({
    reason: "undo",
    seq: changer.seq,
    touched: [touched.record(tableId, recordId)],
  });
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
      .map(({ recordId }) => touched.record(tableId, recordId)),
  });
};

const handlings: { [T in Action["type"]]: Handling<T> } = {
  deleteTable: {
    touches: ({ tableId }) => touched.table(tableId),
    requirements: none,
    conflict: (undoing, { tableId }) => containerConflict(undoing, tableId),
    run: (db, undoSeq, { tableId }) => deleteTable(db, undoSeq, tableId).change.inverse,
  },
  restoreTable: {
    touches: ({ tableId, name }) => touched.table(tableId, name),
    requirements: none,
    conflict: noConflict,
    run: (db, _, { tableId }) => restoreTable(db, tableId).change.inverse,
  },
  renameTable: {
    touches: ({ tableId, name }) => touched.table(tableId, name),
    requirements: none,
    conflict: noConflict,
    run: (db, _, action) => renameTable(db, action).change.inverse,
  },
  deleteField: {
    touches: ({ tableId, fieldId }) => touched.field(tableId, fieldId),
    requirements: itsTable,
    conflict: (undoing, { tableId }) => containerConflict(undoing, tableId),
    run: (db, undoSeq, { fieldId }) => deleteField(db, undoSeq, fieldId).change.inverse,
  },
  restoreField: {
    touches: ({ tableId, fieldId, name }) => touched.field(tableId, fieldId, name),
    requirements: itsTable,
    conflict: noConflict,
    run: (db, _, { tableId, fieldId }) => restoreField(db, tableId, fieldId).change.inverse,
  },
  renameField: {
    touches: ({ tableId, fieldId, name }) => touched.field(tableId, fieldId, name),
    requirements: itsTable,
    conflict: noConflict,
    run: (db, _, action) => renameField(db, action).change.inverse,
  },
  writeValues: {
    touches: () => [],
    requirements: ({ tableId, values }) => [
      { kind: "table", tableId },
      ...values.map(([fieldId]): Requirement => ({ kind: "field", tableId, fieldId })),
    ],
    conflict: (undoing, action) => recordConflict(undoing, action, action.expectedVersion),
    run: (db, _, action) => {
      const table = findTable(db, action.tableId);
      const values = replaceValues(db, table, action.recordId, action.values);
      setVersion(db, table, action.recordId, action.version);
      return {
        ...action,
        expectedVersion: action.version,
        version: action.expectedVersion,
        values,
      };
    },
  },
  deleteRecord: {
    touches: () => [],
    requirements: itsTable,
    conflict: (undoing, action) => recordConflict(undoing, action, action.expectedVersion),
    run: (db, _, { tableId, recordId }) => ({
      type: "insertRecord",
      tableId,
      recordId,
      ...deleteRow(db, findTable(db, tableId), recordId),
    }),
  },
  insertRecord: {
    touches: () => [],
    requirements: itsTable,
    conflict: (undoing, action) => recordConflict(undoing, action, undefined),
    run: (db, _, { tableId, recordId, version, values }) => {
      insertRow(db, findTable(db, tableId), recordId, version, values);
      return { type: "deleteRecord", tableId, recordId, expectedVersion: version };
    },
  },
};

const handlingOf = <T extends Action["type"]>(action: ActionOf<T>): Handling<T> =>
  handlings[action.type];

const blocks = (action: Action) => {
  const needs = handlingOf(action).touches(action);
  const covers = action.type === "deleteTable";
  return (touch: Touch) =>
    needs.some((need) => sameTouch(need, touch) || (covers && inside(need, touch)));
};

const schemaConflictIn = (later: Entry[], inverse: Action[]) => {
  const blockers = inverse.map(blocks);
  for (const entry of later) {
    const overlapping = entry.touches.filter((t) => blockers.some((blocked) => blocked(t)));
    if (overlapping.length > 0)
      return new ConflictError({ reason: "undo", seq: entry.seq, touched: overlapping });
  }
  return undefined;
};

export const undo = (db: Sqlite, undoSeq: Seq, target: Seq) => {
  const entry = findEntry(db, target, undoSeq);
  if (entry === undefined) throw new UnknownIdError("seq", target);
  const later = inEffect(entriesBetween(db, target, undoSeq));
  const conflict = schemaConflictIn(later, entry.inverse);
  if (conflict !== undefined) throw conflict;
  const undoing = { db, target: entry, later };
  const changes = entry.inverse.map((action): Change => {
    const handling = handlingOf(action);
    for (const requirement of handling.requirements(action)) {
      if (!isLive(db, requirement)) {
        const removed = later.find(({ touches }) => touches.some((t) => sameTouch(t, requirement)));
        assert(removed !== undefined, "a later entry in effect removed what the undo needs");
        throw new ConflictError({ reason: "undo", seq: removed.seq, touched: [requirement] });
      }
    }
    const refused = handling.conflict(undoing, action);
    if (refused !== undefined) throw refused;
    return { inverse: handling.run(db, undoSeq, action), touches: handling.touches(action) };
  });
  return { result: undoResult.parse({}), changes, undoes: target };
};
