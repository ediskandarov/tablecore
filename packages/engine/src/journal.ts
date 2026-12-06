import {
  type ApplyOptions,
  applyOptions,
  clockReading,
  earliestTimestamp,
  type Revised,
  type Revision,
  revision,
  type Seq,
  seq,
  type Timestamp,
  timestamp,
  timestampAt,
  type Touch,
} from "@tablecore/schema";
import { z } from "zod";

import { type Action, type Change, type Changed, sameTouch } from "./actions.ts";
import { type Entry, entry, entryColumns } from "./entry.ts";
import { ClockError, ConflictError } from "./errors.ts";
import { isSchemaAction } from "./handlings.ts";
import { listSoftDeletes } from "./metadata.ts";
import { quote, sql, type Sqlite } from "./sqlite.ts";

const journalName = "_journal";

const journal = quote(journalName);

const document = quote("_document");

export const createJournal = (db: Sqlite) => {
  db.run(
    sql`CREATE TABLE IF NOT EXISTS ${journal} (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      undoes INTEGER,
      revision INTEGER NOT NULL DEFAULT 0,
      at TEXT NOT NULL,
      inverse TEXT NOT NULL DEFAULT '[]',
      touches TEXT NOT NULL DEFAULT '[]'
    )`,
  );
  db.run(sql`CREATE TABLE IF NOT EXISTS ${document} (revision INTEGER NOT NULL, at TEXT NOT NULL)`);
  db.run(
    sql`INSERT INTO ${document} (revision, at) SELECT 0, ? WHERE NOT EXISTS (SELECT 1 FROM ${document})`,
    [earliestTimestamp],
  );
};

export const currentRevision = (db: Sqlite): Revision => {
  const [row] = db.all(sql`SELECT revision FROM ${document}`);
  return revision.parse(row?.["revision"]);
};

export const lastTime = (db: Sqlite): Timestamp => {
  const [row] = db.all(sql`SELECT at FROM ${document}`);
  return timestamp.parse(row?.["at"]);
};

export type Clock = () => number;

const issueTime = (db: Sqlite, clock: Clock): Timestamp => {
  const reading: unknown = clock();
  const parsed = clockReading.safeParse(reading);
  if (!parsed.success) throw new ClockError(reading);
  const read = timestampAt(parsed.data);
  const last = lastTime(db);
  return read > last ? read : last;
};

export const revisionAfter = (before: Revision, inverse: readonly Action[]): Revision =>
  revision.parse(before + (inverse.some(isSchemaAction) ? 1 : 0));

const touchesOf = (change: Change): Touch[] => ("touches" in change ? change.touches : []);

const uniqueTouches = (touches: Touch[]) =>
  touches.filter((t, index) => touches.findIndex((other) => sameTouch(t, other)) === index);

export const journaled = <R>(
  db: Sqlite,
  clock: Clock,
  options: ApplyOptions | undefined,
  work: (seq: Seq, at: Timestamp) => { result: R; changes: Change[]; undoes?: Seq },
): Revised<R> =>
  db.transaction(() => {
    const { expectedRevision } = applyOptions.parse(options ?? {});
    const before = currentRevision(db);
    if (expectedRevision !== undefined && expectedRevision !== before) {
      throw new ConflictError({ reason: "revision", revision: before });
    }
    const at = issueTime(db, clock);
    const appended = seq.parse(
      db.run(sql`INSERT INTO ${journal} (at) VALUES (?)`, [at]).lastInsertRowid,
    );
    const { result, changes, undoes = null } = work(appended, at);
    const inverse = changes.map(({ inverse }) => inverse).toReversed();
    const after = revisionAfter(before, inverse);
    db.run(
      sql`UPDATE ${journal} SET undoes = ?, revision = ?, inverse = ?, touches = ? WHERE seq = ?`,
      [
        undoes,
        after,
        JSON.stringify(inverse),
        JSON.stringify(uniqueTouches(changes.flatMap(touchesOf))),
        appended,
      ],
    );
    db.run(sql`UPDATE ${document} SET revision = ?, at = ?`, [after, at]);
    return { seq: appended, revision: after, result };
  });

export const changedOneOrBatch = <R, C extends Change>(
  changed: Changed<R, C> | Changed<R, C>[],
): { result: R | R[]; changes: C[] } =>
  Array.isArray(changed)
    ? { result: changed.map(({ result }) => result), changes: changed.map(({ change }) => change) }
    : { result: changed.result, changes: [changed.change] };

export const findEntry = (db: Sqlite, target: Seq, before: Seq): Entry | undefined => {
  const [row] = db.all(sql`SELECT ${entryColumns} FROM ${journal} WHERE seq = ? AND seq < ?`, [
    target,
    before,
  ]);
  return row === undefined ? undefined : entry.parse(row);
};

export const entriesBetween = (db: Sqlite, after: Seq, before: Seq): Entry[] =>
  db
    .all(sql`SELECT ${entryColumns} FROM ${journal} WHERE seq > ? AND seq < ? ORDER BY seq DESC`, [
      after,
      before,
    ])
    .map((row) => entry.parse(row));

export const listEntries = (db: Sqlite): Entry[] =>
  db.all(sql`SELECT ${entryColumns} FROM ${journal} ORDER BY seq`).map((row) => entry.parse(row));

export const seqCounter = (db: Sqlite) => {
  const [row] = db.all(sql`SELECT seq FROM sqlite_sequence WHERE name = ?`, [journalName]);
  return z
    .int()
    .nonnegative()
    .parse(row?.["seq"] ?? 0);
};

export const pruneJournal = (db: Sqlite, keepLast: number) =>
  db.run(
    sql`DELETE FROM ${journal} WHERE seq NOT IN (SELECT seq FROM ${journal} ORDER BY seq DESC LIMIT ?)`,
    [keepLast],
  );

export const softDeletesOutsideJournal = (db: Sqlite) => {
  const kept = new Set(db.all(sql`SELECT seq FROM ${journal}`).map((row) => seq.parse(row["seq"])));
  return listSoftDeletes(db).filter((softDelete) => !kept.has(softDelete.seq));
};
