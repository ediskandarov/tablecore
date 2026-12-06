import assert from "node:assert/strict";

import { type Seq, type TableId, type Touch, undoResult } from "@tablecore/schema";

import {
  type Action,
  type ActionOf,
  inside,
  overlaps,
  type Requirement,
  sameTouch,
  touched,
} from "./actions.ts";
import { ConflictError, UnknownIdError } from "./errors.ts";
import { type Change, entriesBetween, type Entry, findEntry } from "./journal.ts";
import { findTable, isFieldLive, isTableLive } from "./metadata.ts";
import { deleteRow, insertRow, replaceValues, setVersion, versionOf } from "./records.ts";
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

type Handling<T extends Action["type"]> = {
  touches: (action: ActionOf<T>) => Touch[];
  requirements: (action: ActionOf<T>) => Requirement[];
  covers: boolean;
  run: (db: Sqlite, undoSeq: Seq, action: ActionOf<T>) => Action;
};

const none = (): Requirement[] => [];

const itsTable = ({ tableId }: { tableId: TableId }): Requirement[] => [{ kind: "table", tableId }];

const handlings: { [T in Action["type"]]: Handling<T> } = {
  deleteTable: {
    touches: ({ tableId }) => touched.table(tableId),
    requirements: none,
    covers: true,
    run: (db, undoSeq, { tableId }) => deleteTable(db, undoSeq, tableId).change.inverse,
  },
  restoreTable: {
    touches: ({ tableId, name }) => touched.table(tableId, name),
    requirements: none,
    covers: false,
    run: (db, _, { tableId }) => restoreTable(db, tableId).change.inverse,
  },
  renameTable: {
    touches: ({ tableId, name }) => touched.table(tableId, name),
    requirements: none,
    covers: false,
    run: (db, _, action) => renameTable(db, action).change.inverse,
  },
  deleteField: {
    touches: ({ tableId, fieldId }) => touched.field(tableId, fieldId),
    requirements: itsTable,
    covers: true,
    run: (db, undoSeq, { fieldId }) => deleteField(db, undoSeq, fieldId).change.inverse,
  },
  restoreField: {
    touches: ({ tableId, fieldId, name }) => touched.field(tableId, fieldId, name),
    requirements: itsTable,
    covers: false,
    run: (db, _, { tableId, fieldId }) => restoreField(db, tableId, fieldId).change.inverse,
  },
  renameField: {
    touches: ({ tableId, fieldId, name }) => touched.field(tableId, fieldId, name),
    requirements: itsTable,
    covers: false,
    run: (db, _, action) => renameField(db, action).change.inverse,
  },
  writeValues: {
    touches: ({ tableId, recordId, values }) => touched.values(tableId, recordId, values),
    requirements: ({ tableId, values }) => [
      { kind: "table", tableId },
      ...values.map(([fieldId]): Requirement => ({ kind: "field", tableId, fieldId })),
    ],
    covers: false,
    run: (db, _, action) => {
      const table = findTable(db, action.tableId);
      const version = versionOf(db, table, action.recordId);
      const values = replaceValues(db, table, action.recordId, action.values);
      setVersion(db, table, action.recordId, action.version);
      return { ...action, version, values };
    },
  },
  deleteRecord: {
    touches: ({ tableId, recordId }) => touched.record(tableId, recordId),
    requirements: itsTable,
    covers: false,
    run: (db, _, { tableId, recordId }) => ({
      type: "insertRecord",
      tableId,
      recordId,
      ...deleteRow(db, findTable(db, tableId), recordId),
    }),
  },
  insertRecord: {
    touches: ({ tableId, recordId }) => touched.record(tableId, recordId),
    requirements: itsTable,
    covers: false,
    run: (db, _, { tableId, recordId, version, values }) => {
      insertRow(db, findTable(db, tableId), recordId, version, values);
      return { type: "deleteRecord", tableId, recordId };
    },
  },
};

const handlingOf = <T extends Action["type"]>(action: ActionOf<T>): Handling<T> =>
  handlings[action.type];

const blocks = (action: Action) => {
  const handling = handlingOf(action);
  const needs = handling.touches(action);
  return (touch: Touch) =>
    needs.some((need) => overlaps(need, touch) || (handling.covers && inside(need, touch)));
};

const conflictIn = (later: Entry[], inverse: Action[]) => {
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
  const conflict = conflictIn(later, entry.inverse);
  if (conflict !== undefined) throw conflict;
  const changes = entry.inverse.map((action): Change => {
    const handling = handlingOf(action);
    for (const requirement of handling.requirements(action)) {
      if (!isLive(db, requirement)) {
        const removed = later.find(({ touches }) => touches.some((t) => sameTouch(t, requirement)));
        assert(removed !== undefined, "a later entry in effect removed what the undo needs");
        throw new ConflictError({ reason: "undo", seq: removed.seq, touched: [requirement] });
      }
    }
    return { inverse: handling.run(db, undoSeq, action), touches: handling.touches(action) };
  });
  return { result: undoResult.parse({}), changes, undoes: target };
};
