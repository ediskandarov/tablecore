import {
  engineColumn,
  engineColumns,
  fieldId,
  isEngineColumn,
  type Name,
  type RecordId,
  recordId,
  type Revision,
  revision,
  seq,
  type TableId,
  tableId,
  type TableMetadata,
  timestamp,
  version,
} from "@tablecore/schema";
import { z } from "zod";

import { codecs, storageClass } from "./codecs.ts";
import type { Entry } from "./entry.ts";
import {
  currentRevision,
  lastTime,
  listEntries,
  revisionAfter,
  seqCounter,
  softDeletesOutsideJournal,
} from "./journal.ts";
import {
  type ColumnField,
  type Holding,
  isColumnField,
  linkColumns,
  linkTableName,
  linkTablePrefix,
  storedLinks,
} from "./links.ts";
import {
  type DeletedColumnName,
  deletedColumnName,
  deletedFieldsOf,
  type DeletedTableName,
  deletedTableName,
  listDeletedTables,
  listLinkFields,
  listTables,
  liveTable,
} from "./metadata.ts";
import { idColumn, recordIdsOf } from "./records.ts";
import { rowColumnNamesOf, selectRowColumns, storedRowDecoderOf } from "./rows.ts";
import { quote, sql, type Sqlite } from "./sqlite.ts";
import { checkJournalTimes, type TimeCheck, timeCheckOf } from "./timeCheck.ts";
import { type VersionCheck, versionCheckOf } from "./versions.ts";

const storageClassViolation = z.strictObject({
  invariant: z.literal("storageClass"),
  tableId,
  fieldId,
  expected: storageClass,
  found: z.array(storageClass),
});

const physicalSchema = z.literal("physicalSchema");

const physicalSchemaViolation = z.discriminatedUnion("problem", [
  z.strictObject({
    invariant: physicalSchema,
    problem: z.enum(["missingTable", "extraTable"]),
    table: z.string(),
  }),
  z.strictObject({
    invariant: physicalSchema,
    problem: z.enum(["missingColumn", "extraColumn"]),
    table: z.string(),
    column: z.string(),
  }),
  z.strictObject({
    invariant: physicalSchema,
    problem: z.literal("declaredType"),
    table: z.string(),
    column: z.string(),
    declaredType: z.string(),
  }),
]);

const recordConformanceViolation = z.strictObject({
  invariant: z.literal("recordConformance"),
  tableId,
  recordId: recordId.nullable(),
  issues: z.array(
    z.looseObject({
      code: z.string(),
      path: z.array(z.union([z.string(), z.number(), z.symbol()])),
      message: z.string(),
    }),
  ),
});

const softDeleteViolation = z.strictObject({
  invariant: z.literal("softDelete"),
  tableId,
  fieldId: fieldId.nullable(),
  seq,
});

const versionViolation = z.strictObject({
  invariant: z.literal("version"),
  tableId,
  recordId,
  version,
});

const seqViolation = z.strictObject({
  invariant: z.literal("seq"),
  problem: z.enum(["undoesLater", "counterBehind"]),
  seq,
});

const revisionInvariant = z.literal("revision");

const revisionViolation = z.discriminatedUnion("problem", [
  z.strictObject({
    invariant: revisionInvariant,
    problem: z.literal("entry"),
    seq,
    expected: revision,
    found: revision,
  }),
  z.strictObject({
    invariant: revisionInvariant,
    problem: z.literal("document"),
    expected: revision,
    found: revision,
  }),
]);

const timeInvariant = z.literal("time");

const timeViolation = z.discriminatedUnion("problem", [
  z.strictObject({
    invariant: timeInvariant,
    problem: z.literal("entry"),
    seq,
    at: timestamp,
    previous: timestamp,
  }),
  z.strictObject({
    invariant: timeInvariant,
    problem: z.literal("document"),
    expected: timestamp,
    found: timestamp,
  }),
  z.strictObject({
    invariant: timeInvariant,
    problem: z.literal("createdAfterUpdated"),
    tableId,
    recordId,
    createdAt: timestamp,
    updatedAt: timestamp,
  }),
  z.strictObject({
    invariant: timeInvariant,
    problem: z.literal("afterDocument"),
    tableId,
    recordId,
    updatedAt: timestamp,
    lastTime: timestamp,
  }),
  z.strictObject({
    invariant: timeInvariant,
    problem: z.literal("version"),
    tableId,
    recordId,
    version,
    expected: timestamp,
    found: timestamp,
  }),
]);

const linkInvariant = z.literal("link");

const linkViolation = z.discriminatedUnion("problem", [
  z.strictObject({
    invariant: linkInvariant,
    problem: z.literal("missingTable"),
    fieldId,
    table: z.string(),
  }),
  z.strictObject({ invariant: linkInvariant, problem: z.literal("extraTable"), table: z.string() }),
  z.strictObject({
    invariant: linkInvariant,
    problem: z.enum(["missingColumn", "extraColumn"]),
    fieldId,
    table: z.string(),
    column: z.string(),
  }),
  z.strictObject({
    invariant: linkInvariant,
    problem: z.literal("missingTargetTable"),
    fieldId,
    targetTableId: tableId,
  }),
  z.strictObject({
    invariant: linkInvariant,
    problem: z.literal("missingRecord"),
    fieldId,
    recordId,
  }),
  z.strictObject({
    invariant: linkInvariant,
    problem: z.enum(["missingTarget", "duplicate"]),
    fieldId,
    recordId,
    targetId: recordId,
  }),
]);

type LinkViolation = z.output<typeof linkViolation>;

export const violation = z.discriminatedUnion("invariant", [
  storageClassViolation,
  physicalSchemaViolation,
  linkViolation,
  recordConformanceViolation,
  softDeleteViolation,
  versionViolation,
  seqViolation,
  revisionViolation,
  timeViolation,
]);

export type Violation = z.output<typeof violation>;

const engineTables = new Set(["_tables", "_fields", "_journal", "_document"]);

const isEngineTable = (name: string) => engineTables.has(name) || name.startsWith("sqlite_");

const isLinkTable = (name: string) => name.startsWith(linkTablePrefix);

const allSqlTables = (db: Sqlite) =>
  db
    .all(sql`SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name`)
    .map((row) => z.string().parse(row["name"]))
    .filter((name) => !isEngineTable(name));

const sqlTables = (db: Sqlite) => allSqlTables(db).filter((name) => !isLinkTable(name));

const sqlColumn = z.object({ name: z.string(), type: z.string() });

const sqlColumnsOf = (db: Sqlite, table: string) =>
  db
    .all(sql`SELECT name, type FROM pragma_table_xinfo(?)`, [table])
    .map((row) => sqlColumn.parse(row));

type Difference = { kind: "missing" | "extra"; name: string };

const missingAndExtra = (expected: readonly string[], present: readonly string[]): Difference[] => {
  const absentFrom = (names: readonly string[]) => {
    const set = new Set(names);
    return (name: string) => !set.has(name);
  };
  return [
    ...expected.filter(absentFrom(present)).map((name): Difference => ({ kind: "missing", name })),
    ...present.filter(absentFrom(expected)).map((name): Difference => ({ kind: "extra", name })),
  ];
};

type SqlColumnName = Name | DeletedColumnName;

type SqlColumn = { name: SqlColumnName; field: ColumnField };

type SqlTable = { tableId: TableId; columns: SqlColumn[] } & (
  | { kind: "live"; name: Name; metadata: TableMetadata }
  | { kind: "deleted"; name: DeletedTableName }
);

const expectedLayout = (db: Sqlite): SqlTable[] => {
  const columnsOf = (table: TableMetadata): SqlColumn[] => [
    ...table.fields.filter(isColumnField).map((field) => ({ name: field.name, field })),
    ...deletedFieldsOf(db, table.id)
      .filter(isColumnField)
      .map((field) => ({ name: deletedColumnName(field.id), field })),
  ];
  return [
    ...listTables(db).map((table): SqlTable => ({
      kind: "live",
      tableId: table.id,
      name: table.name,
      columns: columnsOf(table),
      metadata: table,
    })),
    ...listDeletedTables(db).map((table): SqlTable => ({
      kind: "deleted",
      tableId: table.id,
      name: deletedTableName(table.id),
      columns: columnsOf(table),
    })),
  ];
};

type RecordChecks = { versions: VersionCheck; times: TimeCheck };

const checkTable = (db: Sqlite, table: SqlTable, checks: RecordChecks): Violation[] => {
  const sqlColumns = sqlColumnsOf(db, table.name);
  const columns = sqlColumns.map((column) => column.name);
  const expected = [...engineColumns, ...table.columns.map((column) => column.name)];
  return [
    ...missingAndExtra(expected, columns).map(({ kind, name }): Violation => ({
      invariant: "physicalSchema",
      problem: `${kind}Column`,
      table: table.name,
      column: name,
    })),
    ...sqlColumns
      .filter((column) => !isEngineColumn(column.name) && column.type !== "")
      .map((column): Violation => ({
        invariant: "physicalSchema",
        problem: "declaredType",
        table: table.name,
        column: column.name,
        declaredType: column.type,
      })),
    ...checkStorageClasses(
      db,
      table,
      table.columns.filter((column) => columns.includes(column.name)),
    ),
    ...checkRecords(db, table, columns),
    ...(engineColumns.every((name) => columns.includes(name))
      ? [
          ...(table.kind === "live"
            ? checks.versions(table.metadata).map((wrong): Violation => ({
                invariant: "version",
                ...wrong,
              }))
            : []),
          ...checks.times(table),
        ]
      : []),
  ];
};

const checkRecords = (db: Sqlite, table: SqlTable, columns: readonly string[]): Violation[] => {
  if (table.kind === "deleted") return [];
  const fields = table.metadata.fields.filter(isColumnField);
  if (!rowColumnNamesOf(fields).every((name) => columns.includes(name))) return [];
  const decoder = storedRowDecoderOf(fields, "allRules");
  return db
    .all(sql`SELECT ${selectRowColumns(fields)} FROM ${quote(table.name)} ORDER BY ${idColumn}`)
    .flatMap((row): Violation[] => {
      const parsed = decoder.safeParse(row);
      return parsed.success
        ? []
        : [
            {
              invariant: "recordConformance",
              tableId: table.tableId,
              recordId: recordId.safeParse(row[engineColumn.id]).data ?? null,
              issues: parsed.error.issues.map((issue) => ({ ...issue })),
            },
          ];
    });
};

const checkStorageClasses = (db: Sqlite, table: SqlTable, columns: SqlColumn[]): Violation[] =>
  columns.flatMap(({ name, field }) => {
    const expected = codecs[field.fieldType].storageClass;
    const column = quote(name);
    const found = db
      .all(
        sql`SELECT DISTINCT typeof(${column}) AS class FROM ${quote(table.name)} WHERE ${column} IS NOT NULL`,
      )
      .map((row) => storageClass.parse(row["class"]));
    return found.some((storageClass) => storageClass !== expected)
      ? [{ invariant: "storageClass", tableId: table.tableId, fieldId: field.id, expected, found }]
      : [];
  });

const checkSeq = (counter: number, { seq, undoes }: Entry): Violation[] => {
  const undoesLater: Violation[] =
    undoes !== null && undoes >= seq ? [{ invariant: "seq", problem: "undoesLater", seq }] : [];
  const counterBehind: Violation[] =
    seq > counter ? [{ invariant: "seq", problem: "counterBehind", seq }] : [];
  return [...undoesLater, ...counterBehind];
};

const checkRevisionStep = (
  { seq, revision, inverse }: Entry,
  before: Revision | undefined,
): Violation[] => {
  if (before === undefined) return [];
  const expected = revisionAfter(before, inverse);
  return expected === revision
    ? []
    : [{ invariant: "revision", problem: "entry", seq, expected, found: revision }];
};

const checkDocumentRevision = (last: Entry | undefined, found: Revision): Violation[] =>
  last === undefined || last.revision === found
    ? []
    : [{ invariant: "revision", problem: "document", expected: last.revision, found }];

const checkJournal = (db: Sqlite, entries: readonly Entry[]): Violation[] => {
  const counter = seqCounter(db);
  return [
    ...entries.flatMap((entry) => checkSeq(counter, entry)),
    ...entries.flatMap((entry, index) =>
      checkRevisionStep(entry, entry.seq === 1 ? revision.parse(0) : entries[index - 1]?.revision),
    ),
    ...checkDocumentRevision(entries.at(-1), currentRevision(db)),
    ...checkJournalTimes(entries, lastTime(db)),
  ];
};

const checkLinkRows = (db: Sqlite, holding: Holding, target: TableMetadata): Violation[] => {
  const fieldId = holding.field.id;
  const holdingTable = liveTable(db, holding.tableId);
  const holdingRecords = new Set(holdingTable === undefined ? [] : recordIdsOf(db, holdingTable));
  const targets = new Set(recordIdsOf(db, target));
  const seen = new Set<string>();
  const missingRecords = new Set<RecordId>();
  return storedLinks(db, fieldId).flatMap(({ recordId, targetId }): Violation[] => {
    const key = `${recordId}:${targetId}`;
    const duplicate = seen.has(key);
    seen.add(key);
    const missingRecord = !holdingRecords.has(recordId) && !missingRecords.has(recordId);
    if (missingRecord) missingRecords.add(recordId);
    return [
      ...(missingRecord
        ? [
            {
              invariant: "link",
              problem: "missingRecord",
              fieldId,
              recordId,
            } satisfies LinkViolation,
          ]
        : []),
      ...(targets.has(targetId)
        ? []
        : [
            {
              invariant: "link",
              problem: "missingTarget",
              fieldId,
              recordId,
              targetId,
            } satisfies LinkViolation,
          ]),
      ...(duplicate
        ? [
            {
              invariant: "link",
              problem: "duplicate",
              fieldId,
              recordId,
              targetId,
            } satisfies LinkViolation,
          ]
        : []),
    ];
  });
};

const checkLiveLink = (db: Sqlite, holding: Holding, readable: boolean): Violation[] => {
  const { id: fieldId, targetTableId } = holding.field;
  const target = liveTable(db, targetTableId);
  if (target === undefined) {
    return [{ invariant: "link", problem: "missingTargetTable", fieldId, targetTableId }];
  }
  return readable ? checkLinkRows(db, holding, target) : [];
};

const checkLinks = (db: Sqlite, present: readonly string[]): Violation[] => {
  const holdings = listLinkFields(db);
  const expected = new Set<string>(holdings.map(({ field }) => linkTableName(field.id)));
  return [
    ...present
      .filter((table) => isLinkTable(table) && !expected.has(table))
      .map((table): Violation => ({ invariant: "link", problem: "extraTable", table })),
    ...holdings.flatMap(({ live, ...holding }): Violation[] => {
      const fieldId = holding.field.id;
      const table = linkTableName(fieldId);
      if (!present.includes(table)) {
        return [{ invariant: "link", problem: "missingTable", fieldId, table }];
      }
      const columns = sqlColumnsOf(db, table).map(({ name }) => name);
      const differences = missingAndExtra(linkColumns, columns);
      return [
        ...differences.map(({ kind, name }): Violation => ({
          invariant: "link",
          problem: `${kind}Column`,
          fieldId,
          table,
          column: name,
        })),
        ...(live ? checkLiveLink(db, holding, differences.length === 0) : []),
      ];
    }),
  ];
};

export const checkInvariants = (db: Sqlite): Violation[] => {
  const tables = expectedLayout(db);
  const present = sqlTables(db);
  const entries = listEntries(db);
  const checks = { versions: versionCheckOf(db), times: timeCheckOf(db, entries, lastTime(db)) };
  return [
    ...missingAndExtra(
      tables.map((table) => table.name),
      present,
    ).map(({ kind, name }): Violation => ({
      invariant: "physicalSchema",
      problem: `${kind}Table`,
      table: name,
    })),
    ...tables
      .filter((table) => present.includes(table.name))
      .flatMap((table) => checkTable(db, table, checks)),
    ...checkLinks(db, allSqlTables(db)),
    ...softDeletesOutsideJournal(db).map((softDelete): Violation => ({
      invariant: "softDelete",
      ...softDelete,
    })),
    ...checkJournal(db, entries),
  ];
};
