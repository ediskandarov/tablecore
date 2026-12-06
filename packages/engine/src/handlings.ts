import assert from "node:assert/strict";

import {
  type FieldMetadata,
  recordId,
  type Seq,
  type TableId,
  type TableMetadata,
  type Touch,
  type Version,
} from "@tablecore/schema";

import {
  type Action,
  type ActionOf,
  keyOf,
  type RecordRef,
  type Requirement,
  sameTouch,
  touched,
} from "./actions.ts";
import type { Entry } from "./entry.ts";
import { ConflictError } from "./errors.ts";
import {
  isLinkField,
  type LinkField,
  type LinkOwner,
  missingTargets,
  storedLinks,
} from "./links.ts";
import {
  findDeletedField,
  findDeletedTable,
  findTable,
  linkFieldsInto,
  liveTable,
} from "./metadata.ts";
import {
  deleteRow,
  findVersion,
  insertRow,
  recordsChangedAfter,
  replaceValues,
  setVersion,
} from "./records.ts";
import {
  deleteField,
  deleteTable,
  renameField,
  renameTable,
  restoreField,
  restoreTable,
} from "./schemaOperations.ts";
import type { Sqlite } from "./sqlite.ts";

export type Undoing = { db: Sqlite; target: Entry; later: Entry[] };

type CommonHandling<T extends Action["type"]> = {
  requirements: (action: ActionOf<T>) => Requirement[];
  conflict: (undoing: Undoing, action: ActionOf<T>) => ConflictError | undefined;
  run: (db: Sqlite, undoSeq: Seq, action: ActionOf<T>) => Action;
};

type SchemaHandling<T extends Action["type"]> = CommonHandling<T> & {
  kind: "schema";
  touches: (action: ActionOf<T>) => Touch[];
  covers: boolean;
};

type RecordHandling<T extends Action["type"]> = CommonHandling<T> & {
  kind: "record";
  record: (action: ActionOf<T>) => RecordRef;
};

type Handling<T extends Action["type"]> = SchemaHandling<T> | RecordHandling<T>;

const none = (): Requirement[] => [];

const noConflict = () => undefined;

const itsTable = ({ tableId }: { tableId: TableId }): Requirement[] => [{ kind: "table", tableId }];

const itsRecord = ({ tableId, recordId }: RecordRef): RecordRef => ({ tableId, recordId });

const recordConflict = (
  { db, later }: Undoing,
  action: RecordRef,
  expected: Version | undefined,
) => {
  const record = itsRecord(action);
  if (findVersion(db, findTable(db, record.tableId), record.recordId) === expected)
    return undefined;
  const changer = later.find(({ inverse }) => inverse.some(changes(record)));
  assert(changer !== undefined, `a later entry in effect changed Record ${record.recordId}`);
  return new ConflictError({ reason: "undo", seq: changer.seq, touched: touched.record(record) });
};

const containerConflict = ({ db, target }: Undoing, tableId: TableId) => {
  const changed = recordsChangedAfter(db, findTable(db, tableId), target.seq);
  const latest = changed.toSorted((a, b) => b.version - a.version)[0]?.version;
  if (latest === undefined) return undefined;
  return new ConflictError({
    reason: "undo",
    seq: latest,
    touched: changed
      .filter(({ version }) => version === latest)
      .flatMap(({ recordId }) => touched.record({ tableId, recordId })),
  });
};

const goneRecordsConflict = (later: Entry[], gone: RecordRef[]) => {
  for (const { seq, inverse } of later) {
    const removed = gone.filter((record) => inverse.some(changes(record)));
    if (removed.length > 0)
      return new ConflictError({ reason: "undo", seq, touched: removed.flatMap(touched.record) });
  }
  assert.fail("a later entry in effect removed the linked Records");
};

const targetConflict = ({ db, later }: Undoing, field: LinkField) => {
  const tableId = field.targetTableId;
  const target = liveTable(db, tableId);
  if (target === undefined) {
    const touch = { kind: "table", tableId } as const;
    const remover = later.find(({ touches }) => touches.some((t) => sameTouch(t, touch)));
    assert(remover !== undefined, `a later entry in effect removed Table ${tableId}`);
    return new ConflictError({ reason: "undo", seq: remover.seq, touched: [touch] });
  }
  const gone = missingTargets(db, target, [
    ...new Set(storedLinks(db, field.id).map(({ targetId }) => recordId.parse(targetId))),
  ]);
  if (gone.size === 0) return undefined;
  return goneRecordsConflict(
    later,
    [...gone].map((id) => ({ tableId, recordId: id })),
  );
};

const restoredLinksConflict = (undoing: Undoing, fields: FieldMetadata[]) => {
  for (const field of fields.filter(isLinkField)) {
    const refused = targetConflict(undoing, field);
    if (refused !== undefined) return refused;
  }
  return undefined;
};

const linksOutOf = (table: TableMetadata) =>
  table.fields.filter((field) => !isLinkField(field) || field.targetTableId !== table.id);

const makesLive =
  ({ tableId, field }: LinkOwner) =>
  (action: Action) =>
    (action.type === "deleteField" && action.fieldId === field.id) ||
    (action.type === "deleteTable" && action.tableId === tableId);

const linkedTableConflict = ({ db, later }: Undoing, tableId: TableId) => {
  const linking = linkFieldsInto(db, tableId);
  if (linking.length === 0) return undefined;
  for (const { seq, inverse } of later) {
    const enabled = linking.filter((owner) => inverse.some(makesLive(owner)));
    if (enabled.length > 0)
      return new ConflictError({
        reason: "undo",
        seq,
        touched: enabled.flatMap(({ tableId: holder, field }) => touched.field(holder, field.id)),
      });
  }
  assert.fail(`a later entry in effect made a Link Field into Table ${tableId} live`);
};

const handlings: { [T in Action["type"]]: Handling<T> } = {
  deleteTable: {
    kind: "schema",
    touches: ({ tableId }) => touched.table(tableId),
    covers: true,
    requirements: none,
    conflict: (undoing, { tableId }) =>
      linkedTableConflict(undoing, tableId) ?? containerConflict(undoing, tableId),
    run: (db, undoSeq, { tableId }) => deleteTable(db, undoSeq, tableId).change.inverse,
  },
  restoreTable: {
    kind: "schema",
    touches: ({ tableId, name }) => touched.table(tableId, name),
    covers: false,
    requirements: none,
    conflict: (undoing, { tableId }) =>
      restoredLinksConflict(undoing, linksOutOf(findDeletedTable(undoing.db, tableId))),
    run: (db, _, { tableId }) => restoreTable(db, tableId).change.inverse,
  },
  renameTable: {
    kind: "schema",
    touches: ({ tableId, name }) => touched.table(tableId, name),
    covers: false,
    requirements: none,
    conflict: noConflict,
    run: (db, _, action) => renameTable(db, action).change.inverse,
  },
  deleteField: {
    kind: "schema",
    touches: ({ tableId, fieldId }) => touched.field(tableId, fieldId),
    covers: false,
    requirements: itsTable,
    conflict: (undoing, { tableId }) => containerConflict(undoing, tableId),
    run: (db, undoSeq, { fieldId }) => deleteField(db, undoSeq, fieldId).change.inverse,
  },
  restoreField: {
    kind: "schema",
    touches: ({ tableId, fieldId, name }) => touched.field(tableId, fieldId, name),
    covers: false,
    requirements: itsTable,
    conflict: (undoing, { tableId, fieldId }) =>
      restoredLinksConflict(undoing, [findDeletedField(undoing.db, tableId, fieldId)]),
    run: (db, _, { tableId, fieldId }) => restoreField(db, tableId, fieldId).change.inverse,
  },
  renameField: {
    kind: "schema",
    touches: ({ tableId, fieldId, name }) => touched.field(tableId, fieldId, name),
    covers: false,
    requirements: itsTable,
    conflict: noConflict,
    run: (db, _, action) => renameField(db, action).change.inverse,
  },
  writeValues: {
    kind: "record",
    record: itsRecord,
    requirements: ({ tableId, values }) => [
      { kind: "table", tableId },
      ...values.map(([fieldId]): Requirement => ({ kind: "field", tableId, fieldId })),
    ],
    conflict: (undoing, action) => recordConflict(undoing, action, action.expectedVersion),
    run: (db, _, action) => {
      const table = findTable(db, action.tableId);
      const values = replaceValues(db, table, action.recordId, action.values);
      setVersion(db, table, action.recordId, action.version);
      return {
        ...action,
        expectedVersion: action.version,
        version: action.expectedVersion,
        values,
      };
    },
  },
  deleteRecord: {
    kind: "record",
    record: itsRecord,
    requirements: itsTable,
    conflict: (undoing, action) => recordConflict(undoing, action, action.expectedVersion),
    run: (db, _, { tableId, recordId }) => ({
      type: "insertRecord",
      tableId,
      recordId,
      ...deleteRow(db, findTable(db, tableId), recordId),
    }),
  },
  insertRecord: {
    kind: "record",
    record: itsRecord,
    requirements: itsTable,
    conflict: (undoing, action) => recordConflict(undoing, action, undefined),
    run: (db, _, { tableId, recordId, version, values }) => {
      insertRow(db, findTable(db, tableId), recordId, version, values);
      return { type: "deleteRecord", tableId, recordId, expectedVersion: version };
    },
  },
};

export const handlingOf = <T extends Action["type"]>(action: ActionOf<T>): Handling<T> =>
  handlings[action.type];

export const isSchemaAction = (action: Action) => handlingOf(action).kind === "schema";

export const changedRecord = (action: Action): RecordRef | undefined => {
  const handling = handlingOf(action);
  return handling.kind === "record" ? handling.record(action) : undefined;
};

const changes = (record: RecordRef) => (action: Action) => {
  const changed = changedRecord(action);
  return changed !== undefined && keyOf(changed) === keyOf(record);
};
