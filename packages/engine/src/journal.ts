import {
  type ApplyOptions,
  applyOptions,
  type Revision,
  revision,
  type Seq,
  seq,
  type Touch,
  touch,
} from "@tablecore/schema";
import { z } from "zod";

import { type Action, action, isSchemaAction, sameTouch } from "./actions.ts";
import { ConflictError } from "./errors.ts";
import { listSoftDeletes } from "./metadata.ts";
import { quote, type Sqlite } from "./sqlite.ts";

export const journal = quote("_journal");

const document = quote("_document");

export const createJournal = (db: Sqlite) => {
  db.run(
    `CREATE TABLE IF NOT EXISTS ${journal} (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      undoes INTEGER,
      revision INTEGER NOT NULL DEFAULT 0,
      inverse TEXT NOT NULL DEFAULT '[]',
      touches TEXT NOT NULL DEFAULT '[]'
    )`,
  );
  db.run(`CREATE TABLE IF NOT EXISTS ${document} (revision INTEGER NOT NULL)`);
  db.run(
    `INSERT INTO ${document} (revision) SELECT 0 WHERE NOT EXISTS (SELECT 1 FROM ${document})`,
  );
};

export const currentRevision = (db: Sqlite): Revision => {
  const [row] = db.all(`SELECT revision FROM ${document}`);
  return revision.parse(row?.["revision"]);
};

export const revisionAfter = (before: number, inverse: readonly Action[]) =>
  revision.parse(before + (inverse.some(isSchemaAction) ? 1 : 0));

export type Change = { inverse: Action; touches: Touch[] };

export type Changed<R> = { result: R; change: Change };

export type Applied<R> = { seq: Seq; result: R };

export type Revised<R> = { seq: Seq; revision: Revision; result: R };

const json = <S extends z.ZodType>(schema: S) =>
  z
    .string()
    .transform((text): unknown => JSON.parse(text))
    .pipe(schema);

const entry = z.object({
  seq,
  undoes: seq.nullable(),
  revision,
  inverse: json(z.array(action)),
  touches: json(z.array(touch)),
});

export type Entry = z.output<typeof entry>;

const uniqueTouches = (touches: Touch[]) =>
  touches.filter((t, index) => touches.findIndex((other) => sameTouch(t, other)) === index);

export const journaled = <R>(
  db: Sqlite,
  options: ApplyOptions | undefined,
  work: (seq: Seq) => { result: R; changes: Change[]; undoes?: Seq },
): Revised<R> =>
  db.transaction(() => {
    const { expectedRevision } = applyOptions.parse(options ?? {});
    const before = currentRevision(db);
    if (expectedRevision !== undefined && expectedRevision !== before) {
      throw new ConflictError({ reason: "revision", revision: before });
    }
    const appended = seq.parse(db.run(`INSERT INTO ${journal} DEFAULT VALUES`).lastInsertRowid);
    const { result, changes, undoes = null } = work(appended);
    const inverse = changes.map(({ inverse }) => inverse).toReversed();
    const after = revisionAfter(before, inverse);
    db.run(
      `UPDATE ${journal} SET undoes = ?, revision = ?, inverse = ?, touches = ? WHERE seq = ?`,
      [
        undoes,
        after,
        JSON.stringify(inverse),
        JSON.stringify(uniqueTouches(changes.flatMap(({ touches }) => touches))),
        appended,
      ],
    );
    db.run(`UPDATE ${document} SET revision = ?`, [after]);
    return { seq: appended, revision: after, result };
  });

export const changedOneOrBatch = <R>(
  changed: Changed<R> | Changed<R>[],
): { result: R | R[]; changes: Change[] } =>
  Array.isArray(changed)
    ? { result: changed.map(({ result }) => result), changes: changed.map(({ change }) => change) }
    : { result: changed.result, changes: [changed.change] };

export const findEntry = (db: Sqlite, target: Seq, before: Seq): Entry | undefined => {
  const [row] = db.all(
    `SELECT seq, undoes, revision, inverse, touches FROM ${journal} WHERE seq = ? AND seq < ?`,
    [target, before],
  );
  return row === undefined ? undefined : entry.parse(row);
};

export const entriesBetween = (db: Sqlite, after: Seq, before: Seq): Entry[] =>
  db
    .all(
      `SELECT seq, undoes, revision, inverse, touches FROM ${journal} WHERE seq > ? AND seq < ? ORDER BY seq DESC`,
      [after, before],
    )
    .map((row) => entry.parse(row));

export const listEntries = (db: Sqlite): Entry[] =>
  db
    .all(`SELECT seq, undoes, revision, inverse, touches FROM ${journal} ORDER BY seq`)
    .map((row) => entry.parse(row));

export const seqCounter = (db: Sqlite) => {
  const [row] = db.all(`SELECT seq FROM sqlite_sequence WHERE name = '_journal'`);
  return z
    .int()
    .nonnegative()
    .parse(row?.["seq"] ?? 0);
};

export const pruneJournal = (db: Sqlite, keepLast: number) =>
  db.run(
    `DELETE FROM ${journal} WHERE seq NOT IN (SELECT seq FROM ${journal} ORDER BY seq DESC LIMIT ?)`,
    [keepLast],
  );

export const softDeletesOutsideJournal = (db: Sqlite) => {
  const kept = new Set(db.all(`SELECT seq FROM ${journal}`).map((row) => seq.parse(row["seq"])));
  return listSoftDeletes(db).filter((softDelete) => !kept.has(softDelete.seq));
};
