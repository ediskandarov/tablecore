import {
  type RecordId,
  recordId,
  type Seq,
  seq,
  type TableId,
  type TableMetadata,
} from "@tablecore/schema";

import type { Action } from "./actions.ts";
import { listEntries, seqCounter } from "./journal.ts";
import { idColumn, versionColumn } from "./records.ts";
import { quote, type Sqlite } from "./sqlite.ts";

export type WrongVersion = { tableId: TableId; recordId: RecordId; version: Seq };

export type VersionCheck = (table: TableMetadata) => WrongVersion[];

const recordKey = (tableId: TableId, recordId: RecordId) => `${tableId}:${recordId}`;

const changedRecord = (action: Action) =>
  "recordId" in action ? recordKey(action.tableId, action.recordId) : undefined;

const changesByRecord = (db: Sqlite) => {
  const entries = listEntries(db);
  const changes = new Map<string, Set<Seq>>();
  for (const { seq, inverse } of entries) {
    for (const key of inverse.map(changedRecord)) {
      if (key !== undefined) changes.set(key, (changes.get(key) ?? new Set()).add(seq));
    }
  }
  return { oldestKept: entries[0]?.seq, changes };
};

export const versionCheckOf = (db: Sqlite): VersionCheck => {
  const { oldestKept, changes } = changesByRecord(db);
  const counter = seqCounter(db);
  const isRight = (key: string, version: Seq) =>
    version <= counter &&
    (oldestKept === undefined || version < oldestKept || changes.get(key)?.has(version) === true);
  return (table) =>
    db
      .all(`SELECT ${idColumn}, ${versionColumn} FROM ${quote(table.name)} ORDER BY ${idColumn}`)
      .flatMap((row): WrongVersion[] => {
        const id = recordId.safeParse(row["id"]);
        const version = seq.safeParse(row["version"]);
        if (!id.success || !version.success) return [];
        return isRight(recordKey(table.id, id.data), version.data)
          ? []
          : [{ tableId: table.id, recordId: id.data, version: version.data }];
      });
};
