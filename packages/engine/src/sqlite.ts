import type { EngineColumn, Name } from "@tablecore/schema";
import { connect } from "@tursodatabase/database";
import { z } from "zod";

const sqlValue = z.union([z.string(), z.number(), z.bigint(), z.instanceof(Uint8Array), z.null()]);

export type SqlValue = z.output<typeof sqlValue>;

const sqlRows = z.array(z.record(z.string(), sqlValue));

export type SqlRow = z.output<typeof sqlRows>[number];

type EngineName = EngineColumn | `_${string}`;

export class Sql {
  readonly #text: string;

  private constructor(text: string) {
    this.#text = text;
  }

  get text() {
    return this.#text;
  }

  static readonly tag = (strings: TemplateStringsArray, ...parts: readonly Sql[]) =>
    new Sql(strings.reduce((text, string, i) => text + (parts[i - 1]?.text ?? "") + string));

  static readonly identifier = (identifier: Name | EngineName) =>
    new Sql(`"${identifier.replaceAll('"', '""')}"`);

  static readonly join = (parts: readonly Sql[], separator?: Sql) =>
    new Sql(parts.map((part) => part.text).join(separator?.text ?? ", "));
}

export const { tag: sql, identifier: quote, join: joinSql } = Sql;

export const inOrder = async <T, R>(
  items: readonly T[],
  work: (item: T) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = [];
  for (const item of items) results.push(await work(item));
  return results;
};

export type Sqlite = {
  run(statement: Sql, params?: readonly SqlValue[]): Promise<{ lastInsertRowid: number }>;
  all(statement: Sql, params?: readonly SqlValue[]): Promise<SqlRow[]>;
  transaction<T>(work: () => Promise<T>): Promise<T>;
  close(): Promise<void>;
};

export const openSqlite = async (path: string): Promise<Sqlite> => {
  const db = await connect(path);
  return {
    run: async (statement, params = []) => {
      const { lastInsertRowid } = await db.run(statement.text, ...params);
      return { lastInsertRowid };
    },
    all: async (statement, params = []) => {
      const rows: unknown = await db.all(statement.text, ...params);
      return sqlRows.parse(rows);
    },
    transaction: async (work) => {
      await db.exec(sql`BEGIN IMMEDIATE`.text);
      try {
        const result = await work();
        await db.exec(sql`COMMIT`.text);
        return result;
      } catch (error) {
        if (db.inTransaction) await db.exec(sql`ROLLBACK`.text);
        throw error;
      }
    },
    close: async () => {
      try {
        await db.exec(sql`PRAGMA wal_checkpoint(TRUNCATE)`.text);
      } finally {
        await db.close();
      }
    },
  };
};
