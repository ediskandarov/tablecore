import {
  type Name,
  recordId,
  type TableId,
  type Timestamp,
  timestamp,
  version,
} from "@tablecore/schema";

import type { Entry } from "./entry.ts";
import type { Violation } from "./invariants.ts";
import type { DeletedTableName } from "./metadata.ts";
import { createdAtColumn, idColumn, updatedAtColumn, versionColumn } from "./records.ts";
import { quote, sql, type Sqlite } from "./sqlite.ts";

export type TimeCheck = (table: { tableId: TableId; name: Name | DeletedTableName }) => Violation[];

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

export const timeCheckOf = (db: Sqlite, entries: readonly Entry[], last: Timestamp): TimeCheck => {
  const entryTimes = new Map(entries.map(({ seq, at }): [number, Timestamp] => [seq, at]));
  return (table) =>
    db
      .all(
        sql`SELECT ${idColumn}, ${versionColumn}, ${createdAtColumn}, ${updatedAtColumn} FROM ${quote(table.name)} ORDER BY ${idColumn}`,
      )
      .flatMap((row): Violation[] => {
        const id = recordId.safeParse(row["id"]);
        const found = version.safeParse(row["version"]);
        const createdAt = timestamp.safeParse(row["created_at"]);
        const updatedAt = timestamp.safeParse(row["updated_at"]);
        if (!id.success || !found.success || !createdAt.success || !updatedAt.success) return [];
        const record = { tableId: table.tableId, recordId: id.data };
        const expected = entryTimes.get(found.data);
        return [
          ...(createdAt.data > updatedAt.data
            ? [
                {
                  invariant: "time",
                  problem: "createdAfterUpdated",
                  ...record,
                  createdAt: createdAt.data,
                  updatedAt: updatedAt.data,
                } as const,
              ]
            : []),
          ...(updatedAt.data > last
            ? [
                {
                  invariant: "time",
                  problem: "afterDocument",
                  ...record,
                  updatedAt: updatedAt.data,
                  document: last,
                } as const,
              ]
            : []),
          ...(expected !== undefined && expected !== updatedAt.data
            ? [
                {
                  invariant: "time",
                  problem: "version",
                  ...record,
                  version: found.data,
                  expected,
                  found: updatedAt.data,
                } as const,
              ]
            : []),
        ];
      });
};
