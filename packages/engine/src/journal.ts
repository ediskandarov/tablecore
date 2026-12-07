import {
  type ApplyOptions,
  applyOptions,
  type Clock,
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

export const createJournal = async (db: Sqlite) => {
  await db.run(
    sql`CREATE TABLE IF NOT EXISTS ${journal} (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      undoes INTEGER,
      revision INTEGER NOT NULL DEFAULT 0,
      at TEXT NOT NULL,
      inverse TEXT NOT NULL DEFAULT '[]',
      touches TEXT NOT NULL DEFAULT '[]'
    )`,
  );
  await db.run(
    sql`CREATE TABLE IF NOT EXISTS ${document} (revision INTEGER NOT NULL, at TEXT NOT NULL)`,
  );
  await db.run(
    sql`INSERT INTO ${document} (revision, at) SELECT 0, ? WHERE NOT EXISTS (SELECT 1 FROM ${document})`,
    [earliestTimestamp],
  );
};

export const currentRevision = async (db: Sqlite): Promise<Revision> => {
  const [row] = await db.all(sql`SELECT revision FROM ${document}`);
  return revision.parse(row?.["revision"]);
};

export const lastTime = async (db: Sqlite): Promise<Timestamp> => {
  const [row] = await db.all(sql`SELECT at FROM ${document}`);
  return timestamp.parse(row?.["at"]);
};

const issueTime = async (db: Sqlite, clock: Clock): Promise<Timestamp> => {
  const reading: unknown = clock();
  const parsed = clockReading.safeParse(reading);
  if (!parsed.success) throw new ClockError(reading);
  const read = timestampAt(parsed.data);
  const last = await lastTime(db);
  return read > last ? read : last;
};

export const revisionAfter = (before: Revision, inverse: readonly Action[]): Revision =>
  revision.parse(before + (inverse.some(isSchemaAction) ? 1 : 0));

const touchesOf = (change: Change): Touch[] => ("touches" in change ? change.touches : []);

const uniqueTouches = (touches: Touch[]) =>
  touches.filter((t, index) => touches.findIndex((other) => sameTouch(t, other)) === index);

export const requireRevision = async (db: Sqlite, expected: Revision | undefined) => {
  const current = await currentRevision(db);
  if (expected !== undefined && expected !== current) {
    throw new ConflictError({ reason: "revision", revision: current });
  }
  return current;
};

export const journaled = <R>(
  db: Sqlite,
  clock: Clock,
  options: ApplyOptions | undefined,
  work: (seq: Seq, at: Timestamp) => Promise<{ result: R; changes: Change[]; undoes?: Seq }>,
): Promise<Revised<R>> =>
  db.transaction(async () => {
    const { expectedRevision } = applyOptions.parse(options ?? {});
    const before = await requireRevision(db, expectedRevision);
    const at = await issueTime(db, clock);
    const { lastInsertRowid } = await db.run(sql`INSERT INTO ${journal} (at) VALUES (?)`, [at]);
    const appended = seq.parse(lastInsertRowid);
    const { result, changes, undoes = null } = await work(appended, at);
    const inverse = changes.map(({ inverse }) => inverse).toReversed();
    const after = revisionAfter(before, inverse);
    await db.run(
      sql`UPDATE ${journal} SET undoes = ?, revision = ?, inverse = ?, touches = ? WHERE seq = ?`,
      [
        undoes,
        after,
        JSON.stringify(inverse),
        JSON.stringify(uniqueTouches(changes.flatMap(touchesOf))),
        appended,
      ],
    );
    await db.run(sql`UPDATE ${document} SET revision = ?, at = ?`, [after, at]);
    return { seq: appended, revision: after, result };
  });

export const changedOneOrBatch = <R, C extends Change>(
  changed: Changed<R, C> | Changed<R, C>[],
): { result: R | R[]; changes: C[] } =>
  Array.isArray(changed)
    ? { result: changed.map(({ result }) => result), changes: changed.map(({ change }) => change) }
    : { result: changed.result, changes: [changed.change] };

export const findEntry = async (
  db: Sqlite,
  target: Seq,
  before: Seq,
): Promise<Entry | undefined> => {
  const [row] = await db.all(
    sql`SELECT ${entryColumns} FROM ${journal} WHERE seq = ? AND seq < ?`,
    [target, before],
  );
  return row === undefined ? undefined : entry.parse(row);
};

export const entriesBetween = async (db: Sqlite, after: Seq, before: Seq): Promise<Entry[]> =>
  (
    await db.all(
      sql`SELECT ${entryColumns} FROM ${journal} WHERE seq > ? AND seq < ? ORDER BY seq DESC`,
      [after, before],
    )
  ).map((row) => entry.parse(row));

export const listEntries = async (db: Sqlite): Promise<Entry[]> =>
  (await db.all(sql`SELECT ${entryColumns} FROM ${journal} ORDER BY seq`)).map((row) =>
    entry.parse(row),
  );

export const seqCounter = async (db: Sqlite) => {
  const [row] = await db.all(sql`SELECT seq FROM sqlite_sequence WHERE name = ?`, [journalName]);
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

export const softDeletesOutsideJournal = async (db: Sqlite) => {
  const rows = await db.all(sql`SELECT seq FROM ${journal}`);
  const kept = new Set(rows.map((row) => seq.parse(row["seq"])));
  return (await listSoftDeletes(db)).filter((softDelete) => !kept.has(softDelete.seq));
};
