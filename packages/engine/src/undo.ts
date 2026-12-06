import assert from "node:assert/strict";

import { type Seq, type Touch, undoResult } from "@tablecore/schema";

import { type Action, type Change, inside, type Requirement, sameTouch } from "./actions.ts";
import type { Entry } from "./entry.ts";
import { ConflictError, UnknownIdError } from "./errors.ts";
import { handlingOf } from "./handlings.ts";
import { entriesBetween, findEntry } from "./journal.ts";
import { isFieldLive, isTableLive } from "./metadata.ts";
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

const blocks = (action: Action) => {
  const handling = handlingOf(action);
  if (handling.kind === "record") return () => false;
  const needs = handling.touches(action);
  return (touch: Touch) =>
    needs.some((need) => sameTouch(need, touch) || (handling.covers && inside(need, touch)));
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
    const inverse = handling.run(db, undoSeq, action);
    return handling.kind === "schema"
      ? { inverse, touches: handling.touches(action) }
      : { inverse };
  });
  return { result: undoResult.parse({}), changes, undoes: target };
};
