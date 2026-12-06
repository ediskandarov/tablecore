import { type Seq, seq, type Touch, touch } from "@tablecore/schema";
import { z } from "zod";

import { type Action, action, sameTouch } from "./actions.ts";
import { listSoftDeletes } from "./metadata.ts";
import { quote, type Sqlite } from "./sqlite.ts";

export const journal = quote("_journal");

export const createJournal = (db: Sqlite) => {
  db.run(
    `CREATE TABLE IF NOT EXISTS ${journal} (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      undoes INTEGER,
      inverse TEXT NOT NULL DEFAULT '[]',
      touches TEXT NOT NULL DEFAULT '[]'
    )`,
  );
};

export type Change = { inverse: Action; touches: Touch[] };

export type Changed<R> = { result: R; change: Change };

export type Applied<R> = { seq: Seq; result: R };

const json = <S extends z.ZodType>(schema: S) =>
  z
    .string()
    .transform((text): unknown => JSON.parse(text))
    .pipe(schema);

const entry = z.object({
  seq,
  undoes: seq.nullable(),
  inverse: json(z.array(action)),
  touches: json(z.array(touch)),
});

export type Entry = z.output<typeof entry>;

const uniqueTouches = (touches: Touch[]) =>
  touches.filter((t, index) => touches.findIndex((other) => sameTouch(t, other)) === index);

export const journaled = <R>(
  db: Sqlite,
  work: (seq: Seq) => { result: R; changes: Change[]; undoes?: Seq },
): Applied<R> =>
  db.transaction(() => {
    const appended = seq.parse(db.run(`INSERT INTO ${journal} DEFAULT VALUES`).lastInsertRowid);
    const { result, changes, undoes = null } = work(appended);
    db.run(`UPDATE ${journal} SET undoes = ?, inverse = ?, touches = ? WHERE seq = ?`, [
      undoes,
      JSON.stringify(changes.map(({ inverse }) => inverse).toReversed()),
      JSON.stringify(uniqueTouches(changes.flatMap(({ touches }) => touches))),
      appended,
    ]);
    return { seq: appended, result };
  });

export const changedOneOrBatch = <R>(
  changed: Changed<R> | Changed<R>[],
): { result: R | R[]; changes: Change[] } =>
  Array.isArray(changed)
    ? { result: changed.map(({ result }) => result), changes: changed.map(({ change }) => change) }
    : { result: changed.result, changes: [changed.change] };

export const findEntry = (db: Sqlite, target: Seq, before: Seq): Entry | undefined => {
  const [row] = db.all(
    `SELECT seq, undoes, inverse, touches FROM ${journal} WHERE seq = ? AND seq < ?`,
    [target, before],
  );
  return row === undefined ? undefined : entry.parse(row);
};

export const entriesBetween = (db: Sqlite, after: Seq, before: Seq): Entry[] =>
  db
    .all(
      `SELECT seq, undoes, inverse, touches FROM ${journal} WHERE seq > ? AND seq < ? ORDER BY seq DESC`,
      [after, before],
    )
    .map((row) => entry.parse(row));

export const listEntries = (db: Sqlite): Entry[] =>
  db
    .all(`SELECT seq, undoes, inverse, touches FROM ${journal} ORDER BY seq`)
    .map((row) => entry.parse(row));

export const pruneJournal = (db: Sqlite, keepLast: number) =>
  db.run(
    `DELETE FROM ${journal} WHERE seq NOT IN (SELECT seq FROM ${journal} ORDER BY seq DESC LIMIT ?)`,
    [keepLast],
  );

export const softDeletesOutsideJournal = (db: Sqlite) => {
  const kept = new Set(db.all(`SELECT seq FROM ${journal}`).map((row) => seq.parse(row["seq"])));
  return listSoftDeletes(db).filter((softDelete) => !kept.has(softDelete.seq));
};
