import {
  engineColumn,
  recordId,
  type Seq,
  type TableMetadata,
  type Version,
  version,
} from "@tablecore/schema";

import { keyOf, type RecordRef } from "./actions.ts";
import { changedRecord } from "./handlings.ts";
import { listEntries, seqCounter } from "./journal.ts";
import { idColumn, versionColumn } from "./records.ts";
import { quote, sql, type Sqlite } from "./sqlite.ts";

export type WrongVersion = RecordRef & { version: Version };

export type VersionCheck = (table: TableMetadata) => Promise<WrongVersion[]>;

const changesByRecord = async (db: Sqlite) => {
  const entries = await listEntries(db);
  const changes = new Map<string, Set<Seq>>();
  for (const { seq, inverse } of entries) {
    for (const record of inverse.map(changedRecord)) {
      if (record === undefined) continue;
      const key = keyOf(record);
      changes.set(key, (changes.get(key) ?? new Set()).add(seq));
    }
  }
  return { oldestKept: entries[0]?.seq, changes };
};

export const versionCheckOf = async (db: Sqlite): Promise<VersionCheck> => {
  const { oldestKept, changes } = await changesByRecord(db);
  const counter = await seqCounter(db);
  const isRight = (record: RecordRef, found: Version) =>
    found <= counter &&
    (oldestKept === undefined ||
      found < oldestKept ||
      changes.get(keyOf(record))?.has(found) === true);
  return async (table) =>
    (
      await db.all(
        sql`SELECT ${idColumn}, ${versionColumn} FROM ${quote(table.name)} ORDER BY ${idColumn}`,
      )
    ).flatMap((row): WrongVersion[] => {
      const id = recordId.safeParse(row[engineColumn.id]);
      const found = version.safeParse(row[engineColumn.version]);
      if (!id.success || !found.success) return [];
      const record = { tableId: table.id, recordId: id.data };
      return isRight(record, found.data) ? [] : [{ ...record, version: found.data }];
    });
};
