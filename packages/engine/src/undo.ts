import { type Seq, type Touch, undoResult } from "@tablecore/schema";

import {
  type Action,
  type ActionOf,
  overlaps,
  type Requirement,
  requirementsOf,
  sameTouch,
  touchesOf,
} from "./actions.ts";
import { ConflictError, UnknownIdError } from "./errors.ts";
import { type Change, entriesBetween, type Entry, findEntry } from "./journal.ts";
import { fieldColumnsOf, findTable, isFieldLive, isTableLive } from "./metadata.ts";
import { deleteRow, insertRow, readValues, writeValues } from "./records.ts";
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

const conflictIn = (later: Entry[], needs: Touch[]) => {
  for (const entry of later) {
    const touched = entry.touches.filter((t) => needs.some((need) => overlaps(need, t)));
    if (touched.length > 0) return new ConflictError(entry.seq, touched);
  }
  return undefined;
};

const writeValuesBack = (db: Sqlite, action: ActionOf<"writeValues">): Action => {
  const table = findTable(db, action.tableId);
  const inverse: Action = {
    ...action,
    values: readValues(
      db,
      table,
      action.recordId,
      action.values.map(([fieldId]) => fieldId),
    ),
  };
  writeValues(db, table, action.recordId, action.values);
  return inverse;
};

const run = (db: Sqlite, seq: Seq, action: Action): Action => {
  switch (action.type) {
    case "deleteTable":
      return deleteTable(db, seq, action.tableId).change.inverse;
    case "restoreTable":
      restoreTable(db, action.tableId);
      return { type: "deleteTable", tableId: action.tableId };
    case "renameTable":
      return renameTable(db, action).change.inverse;
    case "deleteField":
      return deleteField(db, seq, action.fieldId).change.inverse;
    case "restoreField":
      restoreField(db, action.tableId, action.fieldId);
      return { type: "deleteField", tableId: action.tableId, fieldId: action.fieldId };
    case "renameField":
      return renameField(db, action).change.inverse;
    case "writeValues":
      return writeValuesBack(db, action);
    case "deleteRecord": {
      const table = findTable(db, action.tableId);
      const values = deleteRow(db, table, fieldColumnsOf(db, table), action.recordId);
      return { ...action, type: "insertRecord", values };
    }
    case "insertRecord": {
      const table = findTable(db, action.tableId);
      insertRow(db, table, fieldColumnsOf(db, table), action.recordId, action.values);
      return { type: "deleteRecord", tableId: action.tableId, recordId: action.recordId };
    }
  }
};

export const undo = (db: Sqlite, seq: Seq, target: Seq) => {
  const entry = findEntry(db, target, seq);
  if (entry === undefined) throw new UnknownIdError("seq", target);
  const later = inEffect(entriesBetween(db, target, seq));
  const conflict = conflictIn(later, entry.inverse.flatMap(touchesOf));
  if (conflict !== undefined) throw conflict;
  const changes = entry.inverse.map((action): Change => {
    for (const requirement of requirementsOf(action)) {
      if (!isLive(db, requirement)) {
        const removed = later.find(({ touches }) => touches.some((t) => sameTouch(t, requirement)));
        if (removed === undefined) throw new Error(`Undo of ${target} needs a removed object`);
        throw new ConflictError(removed.seq, [requirement]);
      }
    }
    return { inverse: run(db, seq, action), touches: touchesOf(action) };
  });
  return { result: undoResult.parse({}), changes, undoes: target };
};
