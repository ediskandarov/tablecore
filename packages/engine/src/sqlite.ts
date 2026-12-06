import { Database } from "bun:sqlite";

import type { EngineColumn, Name } from "@tablecore/schema";

export type SqlValue = string | number | bigint | Uint8Array | null;

export type SqlRow = Record<string, SqlValue>;

export type Sqlite = {
  run(sql: string, params?: readonly SqlValue[]): { lastInsertRowid: number };
  all(sql: string, params?: readonly SqlValue[]): SqlRow[];
  transaction<T>(work: () => T): T;
  close(): void;
};

export const openSqlite = (path: string): Sqlite => {
  const db = new Database(path);
  return {
    run: (sql, params = []) => {
      const { lastInsertRowid } = db.prepare(sql).run(...params);
      return { lastInsertRowid: Number(lastInsertRowid) };
    },
    all: (sql, params = []) => db.prepare<SqlRow, SqlValue[]>(sql).all(...params),
    transaction: (work) => db.transaction(work).immediate(),
    close: () => db.close(),
  };
};

type EngineIdentifier = EngineColumn | `_${string}`;

export const quote = (identifier: Name | EngineIdentifier) =>
  `"${identifier.replaceAll('"', '""')}"`;
