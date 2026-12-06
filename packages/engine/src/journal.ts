import { type Seq, seq } from "@tablecore/schema";

import { quote, type Sqlite } from "./sqlite.ts";

const journal = quote("_journal");

export const createJournal = (db: Sqlite) => {
  db.run(`CREATE TABLE IF NOT EXISTS ${journal} (seq INTEGER PRIMARY KEY AUTOINCREMENT)`);
};

export const journaled = <R>(db: Sqlite, work: (seq: Seq) => R): Applied<R> =>
  db.transaction(() => {
    const appended = seq.parse(db.run(`INSERT INTO ${journal} DEFAULT VALUES`).lastInsertRowid);
    return { seq: appended, result: work(appended) };
  });

export type Applied<R> = { seq: Seq; result: R };
