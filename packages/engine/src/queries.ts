import {
  type Condition,
  engineColumn,
  type FieldShapes,
  isEngineColumn,
  type Query,
  type QueryResult,
  querySchemaOf,
  recordId,
  revision,
  type TableMetadata,
} from "@tablecore/schema";
import { z } from "zod";

import { codecs } from "./codecs.ts";
import { ConflictError } from "./errors.ts";
import { currentRevision } from "./journal.ts";
import { isLinkField, type LinkField, linkTable, linkValuesOf } from "./links.ts";
import { idColumn } from "./records.ts";
import { selectRowColumns, storedRowDecoderOf } from "./rows.ts";
import { inOrder, joinSql, quote, type Sql, sql, type Sqlite, type SqlValue } from "./sqlite.ts";

type Clause = { sql: Sql; params: SqlValue[] };

type Target = { kind: "column"; column: Sql } | { kind: "link"; field: LinkField };

const targetOf = (table: TableMetadata, name: string): Target => {
  if (isEngineColumn(name)) return { kind: "column", column: quote(name) };
  const field = table.fields.find((f) => f.name === name);
  if (field === undefined) throw new TypeError(`${name} is not a Field of ${table.name}`);
  return isLinkField(field)
    ? { kind: "link", field }
    : { kind: "column", column: quote(field.name) };
};

const columnOf = (target: Target) => {
  if (target.kind === "link") throw new TypeError("a Link Field has no Column");
  return target.column;
};

const linkOf = (target: Target) => {
  if (target.kind === "column") throw new TypeError("a Column holds no Links");
  return linkTable(target.field.id);
};

const comparisons = {
  eq: sql`=`,
  lt: sql`<`,
  lte: sql`<=`,
  gt: sql`>`,
  gte: sql`>=`,
  before: sql`<`,
  after: sql`>`,
};

const bound = (value: string | number | boolean): Clause =>
  typeof value === "number"
    ? { sql: sql`CAST(? AS REAL)`, params: [value] }
    : {
        sql: sql`?`,
        params: [typeof value === "boolean" ? codecs.checkbox.encode.parse(value) : value],
      };

const clauseOf = (table: TableMetadata, condition: Condition): Clause => {
  const target = targetOf(table, condition.field);
  const recordId = sql`${quote(table.name)}.${idColumn}`;
  switch (condition.op) {
    case "isEmpty":
      return target.kind === "link"
        ? {
            sql: sql`NOT EXISTS (SELECT 1 FROM ${linkOf(target)} WHERE record_id = ${recordId})`,
            params: [],
          }
        : { sql: sql`${columnOf(target)} IS NULL`, params: [] };
    case "includes":
      return {
        sql: sql`EXISTS (SELECT 1 FROM ${linkOf(target)} WHERE record_id = ${recordId} AND target_id = ?)`,
        params: [condition.value],
      };
    case "contains":
      return { sql: sql`instr(${columnOf(target)}, ?) > 0`, params: [condition.value] };
    case "in":
      return {
        sql: sql`${columnOf(target)} IN (SELECT value FROM json_each(?))`,
        params: [JSON.stringify(condition.value)],
      };
    case "eq":
    case "lt":
    case "lte":
    case "gt":
    case "gte":
    case "before":
    case "after": {
      const value = bound(condition.value);
      return {
        sql: sql`${columnOf(target)} ${comparisons[condition.op]} ${value.sql}`,
        params: value.params,
      };
    }
  }
};

const whereOf = (table: TableMetadata, filter: Query["filter"]): Clause => {
  const clauses = filter.map((condition) => clauseOf(table, condition));
  return clauses.length === 0
    ? { sql: sql``, params: [] }
    : {
        sql: sql` WHERE ${joinSql(
          clauses.map(({ sql }) => sql),
          sql` AND `,
        )}`,
        params: clauses.flatMap(({ params }) => params),
      };
};

const orderOf = (table: TableMetadata, sort: Query["sort"]) => {
  const keys = sort.map(({ field, desc }) => {
    const column = columnOf(targetOf(table, field));
    return desc === true
      ? sql`${column} IS NULL, ${column} DESC`
      : sql`${column} IS NULL, ${column}`;
  });
  const byId = sort.some(({ field }) => field === "id") ? [] : [idColumn];
  return joinSql([...keys, ...byId]);
};

const counted = z.strictObject({ count: z.int().nonnegative() });

const statedRevision = z.looseObject({ expectedRevision: revision.optional() });

export const runQuery = async <F extends FieldShapes>(
  db: Sqlite,
  tableNow: () => Promise<TableMetadata>,
  input: unknown,
): Promise<QueryResult<F>> => {
  const current = await currentRevision(db);
  const stated = statedRevision.safeParse(input);
  if (stated.data?.expectedRevision !== undefined && stated.data.expectedRevision !== current) {
    throw new ConflictError({ reason: "revision", revision: current });
  }
  const table = await tableNow();
  const query: Query = querySchemaOf(table.fields).parse(input);
  const where = whereOf(table, query.filter);
  const [row] = await db.all(
    sql`SELECT count(*) AS count FROM ${quote(table.name)}${where.sql}`,
    where.params,
  );
  const { count: rowCount } = counted.parse(row);
  const offset = query.page.index * query.page.size;
  if (offset >= rowCount) return { records: [], rowCount, revision: current };
  const rows = await db.all(
    sql`SELECT ${selectRowColumns(table.fields)} FROM ${quote(table.name)}${where.sql} ORDER BY ${orderOf(table, query.sort)} LIMIT ? OFFSET ?`,
    [...where.params, query.page.size, offset],
  );
  const decode = storedRowDecoderOf<F>(table.fields);
  const records = await inOrder(rows, async (stored) =>
    decode.parse({
      ...stored,
      ...(await linkValuesOf(db, table.fields, recordId.parse(stored[engineColumn.id]))),
    }),
  );
  return { records, rowCount, revision: current };
};
