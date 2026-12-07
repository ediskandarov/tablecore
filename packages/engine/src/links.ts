import {
  engineColumn,
  type FieldId,
  type FieldMetadata,
  type FieldType,
  type RecordId,
  recordId,
  type TableId,
  type TableMetadata,
} from "@tablecore/schema";
import { z } from "zod";

import type { StoredValues } from "./actions.ts";
import { inOrder, quote, sql, type Sqlite } from "./sqlite.ts";

type Typed = { fieldType: FieldType };

type Link<F extends Typed> = Extract<F, { fieldType: "link" }>;

export type LinkField = Link<FieldMetadata>;

export type ColumnField = Exclude<FieldMetadata, LinkField>;

export const isLinkField = <F extends Typed>(field: F): field is Link<F> =>
  field.fieldType === "link";

export const isColumnField = <F extends Typed>(field: F): field is Exclude<F, Link<F>> =>
  !isLinkField(field);

export type Holding = { tableId: TableId; field: LinkField };

export const linkTablePrefix = "_link_";

type LinkTableName = `${typeof linkTablePrefix}${number}`;

export const linkTableName = (field: FieldId): LinkTableName => `${linkTablePrefix}${field}`;

export const linkColumns = ["record_id", "target_id", "position"] as const;

export const linkTable = (field: FieldId) => quote(linkTableName(field));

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

export const readLinks = async (
  db: Sqlite,
  field: FieldId,
  record: RecordId,
): Promise<RecordId[]> =>
  (
    await db.all(
      sql`SELECT target_id FROM ${linkTable(field)} WHERE record_id = ? ORDER BY position`,
      [record],
    )
  ).map((row) => recordId.parse(row["target_id"]));

export const linkValuesOf = async (
  db: Sqlite,
  fields: readonly FieldMetadata[],
  record: RecordId,
): Promise<Record<string, RecordId[]>> =>
  Object.fromEntries(
    await inOrder(
      fields.filter(isLinkField),
      async ({ id, name }): Promise<[string, RecordId[]]> => [
        name,
        await readLinks(db, id, record),
      ],
    ),
  );

export const writeLinks = async (
  db: Sqlite,
  field: FieldId,
  record: RecordId,
  targets: readonly RecordId[],
) => {
  await deleteLinks(db, field, record);
  for (const [position, target] of targets.entries()) {
    await db.run(
      sql`INSERT INTO ${linkTable(field)} (record_id, target_id, position) VALUES (?, ?, ?)`,
      [record, target, position],
    );
  }
};

export const deleteLinks = (db: Sqlite, field: FieldId, record: RecordId) =>
  db.run(sql`DELETE FROM ${linkTable(field)} WHERE record_id = ?`, [record]);

export const linkValuesIn = (fields: readonly FieldMetadata[], values: StoredValues) =>
  values.flatMap(([fieldId, value]) => {
    const field = fields.find(({ id }) => id === fieldId);
    return field !== undefined && isLinkField(field) && Array.isArray(value)
      ? [{ field, value }]
      : [];
  });

const missingTargets = async (
  db: Sqlite,
  target: TableMetadata | undefined,
  ids: readonly RecordId[],
): Promise<Set<RecordId>> => {
  if (target === undefined) return new Set(ids);
  const rows = await db.all(
    sql`SELECT ${quote(engineColumn.id)} FROM ${quote(target.name)} WHERE ${quote(engineColumn.id)} IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(ids)],
  );
  const found = new Set(rows.map((row) => recordId.parse(row[engineColumn.id])));
  return new Set(ids.filter((id) => !found.has(id)));
};

export const firstGoneTarget = async (
  db: Sqlite,
  target: TableMetadata | undefined,
  ids: readonly RecordId[],
  alsoGone: (id: RecordId) => boolean = () => false,
) => {
  const missing = await missingTargets(db, target, ids);
  const index = ids.findIndex((id) => missing.has(id) || alsoGone(id));
  const gone = ids[index];
  return gone === undefined ? undefined : { index, recordId: gone };
};

const storedLink = z.object({
  recordId,
  targetId: recordId,
  position: z.int().nonnegative(),
});

export const storedLinks = async (db: Sqlite, field: FieldId) =>
  (
    await db.all(
      sql`SELECT record_id AS recordId, target_id AS targetId, position FROM ${linkTable(field)} ORDER BY record_id, position`,
    )
  ).map((row) => storedLink.parse(row));

export const holdingRecordsOf = async (
  db: Sqlite,
  field: FieldId,
  target: RecordId,
): Promise<RecordId[]> =>
  (
    await db.all(
      sql`SELECT record_id FROM ${linkTable(field)} WHERE target_id = ? ORDER BY record_id`,
      [target],
    )
  ).map((row) => recordId.parse(row["record_id"]));
