import {
  type Name,
  recordSchemaOf,
  type Seq,
  type TableId,
  type Timestamp,
} from "@tablecore/schema";
import type { z } from "zod";

import type { Entry } from "./entry.ts";
import type { Violation } from "./invariants.ts";
import type { DeletedTableName } from "./metadata.ts";
import { engineColumnsSql, idColumn } from "./records.ts";
import { joinSql, quote, sql, type Sqlite } from "./sqlite.ts";

export type TimeCheck = (table: {
  tableId: TableId;
  name: Name | DeletedTableName;
}) => Promise<Violation[]>;

export const checkJournalTimes = (entries: readonly Entry[], last: Timestamp): Violation[] => [
  ...entries.flatMap(({ seq, at }, index): Violation[] => {
    const previous = entries[index - 1]?.at;
    return previous !== undefined && at < previous
      ? [{ invariant: "time", problem: "entry", seq, at, previous }]
      : [];
  }),
  ...entries
    .slice(-1)
    .flatMap(({ at }): Violation[] =>
      last < at ? [{ invariant: "time", problem: "document", expected: at, found: last }] : [],
    ),
];

const engineRow = recordSchemaOf([]);

type RecordTimeCheck = (tableId: TableId, record: z.output<typeof engineRow>) => Violation[];

const createdAfterUpdated: RecordTimeCheck = (tableId, record) =>
  record.created_at > record.updated_at
    ? [
        {
          invariant: "time",
          problem: "createdAfterUpdated",
          tableId,
          recordId: record.id,
          createdAt: record.created_at,
          updatedAt: record.updated_at,
        },
      ]
    : [];

const afterLastTime =
  (lastTime: Timestamp): RecordTimeCheck =>
  (tableId, record) =>
    record.updated_at > lastTime
      ? [
          {
            invariant: "time",
            problem: "afterDocument",
            tableId,
            recordId: record.id,
            updatedAt: record.updated_at,
            lastTime,
          },
        ]
      : [];

const notAtVersion =
  (entryTimes: ReadonlyMap<Seq, Timestamp>): RecordTimeCheck =>
  (tableId, record) => {
    const expected = entryTimes.get(record.version);
    return expected !== undefined && expected !== record.updated_at
      ? [
          {
            invariant: "time",
            problem: "version",
            tableId,
            recordId: record.id,
            version: record.version,
            expected,
            found: record.updated_at,
          },
        ]
      : [];
  };

export const timeCheckOf = (db: Sqlite, entries: readonly Entry[], last: Timestamp): TimeCheck => {
  const checks = [
    createdAfterUpdated,
    afterLastTime(last),
    notAtVersion(new Map(entries.map(({ seq, at }) => [seq, at]))),
  ];
  return async ({ tableId, name }) =>
    (
      await db.all(
        sql`SELECT ${joinSql(engineColumnsSql)} FROM ${quote(name)} ORDER BY ${idColumn}`,
      )
    ).flatMap((row) => {
      const parsed = engineRow.safeParse(row);
      return parsed.success ? checks.flatMap((check) => check(tableId, parsed.data)) : [];
    });
};
