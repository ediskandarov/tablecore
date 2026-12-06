import {
  type FieldId,
  type FieldMetadata,
  type RecordId,
  recordId,
  type TableId,
  type TableMetadata,
} from "@tablecore/schema";
import { z } from "zod";

import { quote, sql, type Sqlite } from "./sqlite.ts";

export type LinkField = Extract<FieldMetadata, { fieldType: "link" }>;

export type ColumnField = Exclude<FieldMetadata, LinkField>;

export const isLinkField = (field: FieldMetadata): field is LinkField => field.fieldType === "link";

export const isColumnField = (field: FieldMetadata): field is ColumnField => !isLinkField(field);

type LinkTableName = `_link_${number}`;

export const linkTablePrefix = "_link_";

export const linkTableName = (field: FieldId): LinkTableName => `_link_${field}`;

export const linkColumns = ["record_id", "target_id", "position"] as const;

const linkTable = (field: FieldId) => quote(linkTableName(field));

export const createLinkTable = (db: Sqlite, field: FieldId) =>
  db.run(
    sql`CREATE TABLE ${linkTable(field)} (
      record_id INTEGER NOT NULL,
      target_id INTEGER NOT NULL,
      position INTEGER NOT NULL,
      PRIMARY KEY (record_id, position),
      UNIQUE (record_id, target_id)
    )`,
  );

export const dropLinkTable = (db: Sqlite, field: FieldId) =>
  db.run(sql`DROP TABLE ${linkTable(field)}`);

export const readLinks = (db: Sqlite, field: FieldId, record: RecordId): RecordId[] =>
  db
    .all(sql`SELECT target_id FROM ${linkTable(field)} WHERE record_id = ? ORDER BY position`, [
      record,
    ])
    .map((row) => recordId.parse(row["target_id"]));

export const writeLinks = (
  db: Sqlite,
  field: FieldId,
  record: RecordId,
  targets: readonly RecordId[],
) => {
  deleteLinks(db, field, record);
  for (const [position, target] of targets.entries()) {
    db.run(sql`INSERT INTO ${linkTable(field)} (record_id, target_id, position) VALUES (?, ?, ?)`, [
      record,
      target,
      position,
    ]);
  }
};

export const deleteLinks = (db: Sqlite, field: FieldId, record: RecordId) =>
  db.run(sql`DELETE FROM ${linkTable(field)} WHERE record_id = ?`, [record]);

export const missingTargets = (
  db: Sqlite,
  target: TableMetadata | undefined,
  ids: readonly RecordId[],
): Set<RecordId> => {
  if (target === undefined) return new Set(ids);
  const found = new Set(
    db
      .all(
        sql`SELECT ${quote("id")} AS id FROM ${quote(target.name)} WHERE ${quote("id")} IN (SELECT value FROM json_each(?))`,
        [JSON.stringify(ids)],
      )
      .map((row) => z.number().parse(row["id"])),
  );
  return new Set(ids.filter((id) => !found.has(id)));
};

type StoredLink = { recordId: number; targetId: number; position: number };

export const storedLinks = (db: Sqlite, field: FieldId): StoredLink[] =>
  db
    .all(
      sql`SELECT record_id AS recordId, target_id AS targetId, position FROM ${linkTable(field)} ORDER BY record_id, position`,
    )
    .map((row) =>
      z.object({ recordId: z.number(), targetId: z.number(), position: z.number() }).parse(row),
    );

export type LinkOwner = { tableId: TableId; field: LinkField };

export const holdersOf = (db: Sqlite, field: FieldId, target: RecordId): RecordId[] =>
  db
    .all(sql`SELECT record_id FROM ${linkTable(field)} WHERE target_id = ? ORDER BY record_id`, [
      target,
    ])
    .map((row) => recordId.parse(row["record_id"]));
