import { Database } from "bun:sqlite";

import type { EngineColumn, Name } from "@tablecore/schema";

export type SqlValue = string | number | bigint | Uint8Array | null;

export type SqlRow = Record<string, SqlValue>;

type EngineIdentifier = EngineColumn | `_${string}`;

export class Sql {
  private constructor(readonly text: string) {}

  static readonly tag = (strings: TemplateStringsArray, ...parts: readonly Sql[]) =>
    new Sql(strings.reduce((text, string, i) => text + (parts[i - 1]?.text ?? "") + string));

  static readonly identifier = (identifier: Name | EngineIdentifier) =>
    new Sql(`"${identifier.replaceAll('"', '""')}"`);

  static readonly join = (parts: readonly Sql[], separator = new Sql(", ")) =>
    new Sql(parts.map((part) => part.text).join(separator.text));
}

export const { tag: sql, identifier: quote, join: joinSql } = Sql;

export type Sqlite = {
  run(statement: Sql, params?: readonly SqlValue[]): { lastInsertRowid: number };
  all(statement: Sql, params?: readonly SqlValue[]): SqlRow[];
  transaction<T>(work: () => T): T;
  close(): void;
};

export const openSqlite = (path: string): Sqlite => {
  const db = new Database(path);
  return {
    run: (statement, params = []) => {
      const { lastInsertRowid } = db.prepare(statement.text).run(...params);
      return { lastInsertRowid: Number(lastInsertRowid) };
    },
    all: (statement, params = []) => db.prepare<SqlRow, SqlValue[]>(statement.text).all(...params),
    transaction: (work) => db.transaction(work).immediate(),
    close: () => db.close(),
  };
};
