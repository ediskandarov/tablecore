import { describe, expect, test } from "bun:test";

import {
  ConflictError,
  type Document,
  NameTakenError,
  openDocument,
  type Table,
  UnknownIdError,
} from "@tablecore/engine";
import {
  addFieldResult,
  type ColumnFieldType,
  columnFieldType,
  createRecordResult,
  createTableResult,
  type DocumentSchema,
  engineOperators,
  type FieldId,
  fieldId,
  type FieldType,
  fieldType,
  name,
  operators,
  type RecordId,
  recordId,
  recordSchemaOf,
  revision,
  type TableId,
  tableId,
  type Touch,
  updateRecordResult,
} from "@tablecore/schema";
import fc from "fast-check";
import { z, ZodError } from "zod";

import { expectedQuery, type ModelCondition } from "./queryModel.ts";
import {
  recordTouch,
  rejectionOf,
  sequentially,
  untyped,
  untypedQuery,
  withTempFile,
} from "./support.ts";

type Value = string | number | boolean | RecordId[];
type Values = [FieldId, Value | null][];
type FieldSpec = { name: string; label: string } & (
  { fieldType: ColumnFieldType } | { fieldType: "link"; targetTableId: TableId }
);
type FieldModel = { id: FieldId } & FieldSpec;
type Deleted<T> = T & { deletedSeq: number };
type RecordModel = {
  id: RecordId;
  version: number;
  createdAt: number;
  updatedAt: number;
  values: Map<FieldId, Value | null>;
};
type TableModel = {
  id: TableId;
  name: string;
  label: string;
  fields: FieldModel[];
  deletedFields: Deleted<FieldModel>[];
  records: RecordModel[];
};
type Inverse =
  | { do: "deleteTable"; tableId: TableId }
  | { do: "restoreTable"; tableId: TableId; name: string }
  | { do: "renameTable"; tableId: TableId; name: string; label: string }
  | { do: "deleteField"; tableId: TableId; fieldId: FieldId }
  | { do: "restoreField"; tableId: TableId; fieldId: FieldId; name: string }
  | { do: "renameField"; tableId: TableId; fieldId: FieldId; name: string; label: string }
  | {
      do: "writeValues";
      tableId: TableId;
      recordId: RecordId;
      expectedVersion: number;
      version: number;
      updatedAt: number;
      values: Values;
    }
  | { do: "deleteRecord"; tableId: TableId; recordId: RecordId; expectedVersion: number }
  | {
      do: "insertRecord";
      tableId: TableId;
      recordId: RecordId;
      version: number;
      createdAt: number;
      updatedAt: number;
      values: Values;
    };
type Effect = { inverse: Inverse; touches: Touch[] };
type Scope = { tables: TableModel[]; table: TableModel; deleting: RecordId[] };
type Entry = {
  seq: number;
  undoes?: number;
  schema: boolean;
  inverse: Inverse[];
  touches: Touch[];
};
type Model = {
  tables: TableModel[];
  deletedTables: Deleted<TableModel>[];
  journal: Entry[];
  nextSeq: number;
  revision: number;
  clock: number;
  lastAt: number;
  pruned: { seqs: number[]; tableIds: TableId[]; fieldIds: FieldId[] };
};
type Snapshot = { schema: DocumentSchema; records: Record<string, unknown> };
type Real = {
  doc: Document;
  readonly clock: { reading: number };
  readonly path: string;
  readonly handles: Map<TableId, Table>;
  readonly known: Set<string>;
  readonly before: Map<number, Snapshot>;
  current: Snapshot;
};

type Rejection =
  | { by: "zod"; paths: PropertyKey[][]; naming?: string[] }
  | { by: "unknownId"; kind?: "seq"; path?: PropertyKey[] }
  | {
      by: "nameTaken";
      taken: { kind: "table"; name: string } | { kind: "field"; name: string; tableId: TableId };
    }
  | { by: "conflict"; seq: number; touched: Touch[] }
  | { by: "revision"; revision: number }
  | { by: "version"; recordId: number; version: number }
  | { by: "linked"; recordId: number; touched: Touch[] };
type Placeholder = (placeholderId: () => number, seq: number) => unknown;
type Next = { seq: number; at: number };
type Commit = (result: unknown, next: Next) => Effect;
type Outcome = Rejection | { by: "none"; placeholder: Placeholder; commit: Commit };
type Plan = { op: unknown; outcome: Outcome };
type Step<M> = { plan(model: M, targets: M): Plan; toString(): string };
type Target = { apply(op: unknown, options?: unknown): Promise<unknown> };
type Options = { expectedRevision: number } | undefined;

type Tagged = { value: string; valid: boolean };

const tagged = (valid: boolean, ...values: string[]) =>
  fc.constantFrom(...values).map((value): Tagged => ({ value, valid }));

const nameArb = fc.oneof(
  { arbitrary: tagged(true, "a", "b", "c"), weight: 6 },
  { arbitrary: tagged(false, "B", "id", "_a", "sqlite_a"), weight: 1 },
);
const labelArb = fc.oneof(
  { arbitrary: tagged(true, "A", " Label ", "\u{1f600}"), weight: 6 },
  { arbitrary: tagged(false, "", " ", "a\nb"), weight: 1 },
);
const columnFieldTypeArb = fc.constantFrom(...columnFieldType.options);
const fieldTypeArb = fc.constantFrom(...fieldType.options);
const targetArb = fc.option(fc.nat(), { freq: 6 });
const renamedArb = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, { freq: 2 });
const mostly = (likely: boolean) =>
  fc.oneof(
    { arbitrary: fc.constant(likely), weight: 9 },
    { arbitrary: fc.constant(!likely), weight: 1 },
  );

const unknownId = 999_999;

const firstPlaceholderId = 1_000_000;

const withPlaceholderIds = (expected: Touch, received: Touch) =>
  expected.kind === "record" &&
  expected.recordId >= firstPlaceholderId &&
  received.kind === "record"
    ? { ...received, recordId: expected.recordId }
    : received;

const zod = (...paths: PropertyKey[][]): Rejection => ({ by: "zod", paths });
const unknown: Rejection = { by: "unknownId" };
const unknownAt = (...path: PropertyKey[]): Rejection => ({ by: "unknownId", path });
const tableNameTakenRejection = (name: string): Rejection => ({
  by: "nameTaken",
  taken: { kind: "table", name },
});
const fieldNameTakenRejection = (tableId: TableId, name: string): Rejection => ({
  by: "nameTaken",
  taken: { kind: "field", name, tableId },
});
const accepted = (commit: Commit, placeholder: Placeholder = () => ({})): Outcome => ({
  by: "none",
  placeholder,
  commit,
});

const touchKey = (touch: Touch) =>
  JSON.stringify(Object.entries(touch).toSorted(([a], [b]) => a.localeCompare(b)));

const sortedTouches = (touches: readonly Touch[]) => touches.map(touchKey).sort();

const invalidPaths = (tags: Record<string, Tagged>) =>
  Object.entries(tags).flatMap(([key, { valid }]) => (valid ? [] : [[key]]));

const sortedPaths = (paths: PropertyKey[][]) => paths.map((path) => JSON.stringify(path)).sort();

const expectRejection = (error: unknown, rejection: Rejection, prefix: PropertyKey[] = []) => {
  if (rejection.by === "conflict") {
    expect(error).toBeInstanceOf(ConflictError);
    if (!(error instanceof ConflictError)) return;
    const { conflict } = error;
    expect(
      conflict.reason === "undo"
        ? { seq: conflict.seq, touched: sortedTouches(conflict.touched) }
        : conflict,
    ).toEqual<unknown>({ seq: rejection.seq, touched: sortedTouches(rejection.touched) });
    return;
  }
  if (rejection.by === "version") {
    expect(error).toBeInstanceOf(ConflictError);
    expect(
      error instanceof ConflictError && { conflict: error.conflict, path: error.path },
    ).toEqual<unknown>({
      conflict: { reason: "version", recordId: rejection.recordId, version: rejection.version },
      path: prefix,
    });
    return;
  }
  if (rejection.by === "linked") {
    expect(error).toBeInstanceOf(ConflictError);
    if (!(error instanceof ConflictError)) return;
    const { conflict } = error;
    const touched =
      conflict.reason === "linked"
        ? conflict.touched.map((touch, index) => {
            const expected = rejection.touched[index];
            return expected === undefined ? touch : withPlaceholderIds(expected, touch);
          })
        : [];
    expect({ conflict: { ...conflict, touched }, path: error.path }).toEqual<unknown>({
      conflict: { reason: "linked", recordId: rejection.recordId, touched: rejection.touched },
      path: prefix,
    });
    return;
  }
  if (rejection.by === "revision") {
    expect(error).toBeInstanceOf(ConflictError);
    expect(error instanceof ConflictError && error.conflict).toEqual<unknown>({
      reason: "revision",
      revision: rejection.revision,
    });
    return;
  }
  if (rejection.by === "unknownId") {
    expect(error).toBeInstanceOf(UnknownIdError);
    expect(error instanceof UnknownIdError && error.path).toEqual([
      ...prefix,
      ...(rejection.path ?? []),
    ]);
    if (rejection.kind !== undefined) expect(error).toHaveProperty("kind", rejection.kind);
    return;
  }
  if (rejection.by === "nameTaken") {
    expect(error).toBeInstanceOf(NameTakenError);
    if (!(error instanceof NameTakenError)) return;
    const { taken, path } = error;
    expect({ taken, path }).toEqual<unknown>({ taken: rejection.taken, path: [...prefix, "name"] });
    return;
  }
  expect(error).toBeInstanceOf(ZodError);
  if (!(error instanceof ZodError)) return;
  expect([...new Set(sortedPaths(error.issues.map(({ path }) => path)))]).toEqual(
    sortedPaths(rejection.paths.map((path) => [...prefix, ...path])),
  );
  const messages = error.issues.map(({ message }) => message).join("\n");
  for (const named of rejection.naming ?? []) expect(messages).toContain(named);
};

const batchOf = (operations: unknown[]) => ({ type: "batch", operations });

const appliedOf = (applied: unknown) =>
  z
    .strictObject({ seq: z.number(), revision: z.number().optional(), result: z.unknown() })
    .parse(applied);

type Applied =
  { seq: number; revision: number | undefined; effects: Effect[]; undoes?: number } | undefined;

type Journaled = (NonNullable<Applied> & { schema: boolean; viaDocument: boolean }) | undefined;

const applyOne = async (
  target: Target,
  { op, outcome }: Plan,
  options: Options,
  next: Next,
): Promise<Applied> => {
  if (outcome.by === "none") {
    const { seq, revision, result } = appliedOf(await target.apply(op, options));
    return { seq, revision, effects: [outcome.commit(result, next)] };
  }
  expectRejection(await rejectionOf(() => target.apply(op, options)), outcome);
  return undefined;
};

const applyBatch = async <M>(
  target: Target,
  model: M,
  steps: Step<M>[],
  options: Options,
  next: Next,
): Promise<Applied> => {
  const targets = structuredClone(model);
  const predicted = structuredClone(model);
  const plans: Plan[] = [];
  let failed = -1;
  let nextPlaceholderId = firstPlaceholderId;
  const placeholderId = () => nextPlaceholderId++;
  for (const step of steps) {
    const plan = step.plan(predicted, targets);
    if (failed === -1 && plan.outcome.by === "none") {
      plan.outcome.commit(plan.outcome.placeholder(placeholderId, next.seq), next);
    } else if (failed === -1) failed = plans.length;
    plans.push(plan);
  }
  const op = batchOf(plans.map(({ op }) => op));
  const failure = plans[failed]?.outcome;
  if (failure !== undefined && failure.by !== "none") {
    expectRejection(await rejectionOf(() => target.apply(op, options)), failure, [
      "operations",
      failed,
    ]);
    return undefined;
  }
  const applied = appliedOf(await target.apply(op, options));
  const results = z.array(z.unknown()).parse(applied.result);
  const effects = steps.flatMap((step, index) => {
    const plan = step.plan(model, targets);
    expect(plan.op).toEqual(plans[index]?.op);
    return plan.outcome.by === "none" ? [plan.outcome.commit(results[index], next)] : [];
  });
  return { seq: applied.seq, revision: applied.revision, effects };
};

const unknownTableId = (model: Model) =>
  [...model.pruned.tableIds, ...model.deletedTables.map(({ id }) => id)].at(-1) ??
  tableId.parse(unknownId);

const unknownFieldId = (model: Model) =>
  [
    ...model.pruned.fieldIds,
    ...[...model.tables, ...model.deletedTables].flatMap((table) =>
      table.deletedFields.map(({ id }) => id),
    ),
    ...model.deletedTables.flatMap(({ fields }) => fields.map(({ id }) => id)),
  ].at(-1) ?? fieldId.parse(unknownId);

const byId = (a: { id: number }, b: { id: number }) => a.id - b.id;

const touches = {
  table: (tableId: TableId, tableName?: string): Touch[] => [
    { kind: "table", tableId },
    ...(tableName === undefined
      ? []
      : [{ kind: "tableName", name: name.parse(tableName) } as const]),
  ],
  field: (tableId: TableId, fieldId: FieldId, fieldName?: string): Touch[] => [
    { kind: "field", tableId, fieldId },
    ...(fieldName === undefined
      ? []
      : [{ kind: "fieldName", tableId, name: name.parse(fieldName) } as const]),
  ],
};

const pick = <T>(items: T[], target: number | null) =>
  target === null ? undefined : items[target % Math.max(items.length, 1)];

const noValue = (field: FieldSpec): Value | null => (field.fieldType === "link" ? [] : null);

type LinkFieldModel = FieldModel & { fieldType: "link" };
type Holding = { table: TableModel; field: LinkFieldModel };

const isLinkModel = (field: FieldModel): field is LinkFieldModel => field.fieldType === "link";

const liveLinkFields = ({ tables }: { tables: readonly TableModel[] }): Holding[] =>
  tables
    .flatMap((table) => table.fields.filter(isLinkModel).map((field) => ({ table, field })))
    .toSorted((a, b) => a.field.id - b.field.id);

const linkFieldsInto = (model: Model, tableId: TableId) =>
  liveLinkFields(model).filter(
    ({ table, field }) => field.targetTableId === tableId && table.id !== tableId,
  );

const linkTargetId = (targets: Model, target: number | null) =>
  pick(targets.tables, target)?.id ?? unknownTableId(targets);

type FieldArg =
  | { name: string; label: string; fieldType: ColumnFieldType }
  | { name: string; label: string; fieldType: "link"; target: number | null };

const lookupTable = (model: Model, targets: Model, target: number | null) => {
  const id = pick(targets.tables, target)?.id ?? unknownTableId(targets);
  return { id, table: model.tables.find((table) => table.id === id) };
};

const lookupField = (model: Model, id: FieldId) => {
  for (const table of model.tables) {
    const field = table.fields.find((field) => field.id === id);
    if (field !== undefined) return { table, field };
  }
  return undefined;
};

const renameOf = (name: Tagged | null, label: Tagged | null) => ({
  ...(name === null ? {} : { name: name.value }),
  ...(label === null ? {} : { label: label.value }),
});

const renameTags = (name: Tagged | null, label: Tagged | null) => ({
  ...(name === null ? {} : { name }),
  ...(label === null ? {} : { label }),
});

const renameRejection = (name: Tagged | null, label: Tagged | null) => {
  if (name === null && label === null) return zod([]);
  const invalid = invalidPaths(renameTags(name, label));
  return invalid.length > 0 ? zod(...invalid) : undefined;
};

class CreateTable implements Step<Model> {
  constructor(
    readonly name: Tagged,
    readonly label: Tagged,
    readonly fields: FieldArg[],
  ) {}

  plan(model: Model, targets: Model): Plan {
    const op = { type: "createTable", name: this.name.value, label: this.label.value };
    const fields = this.fields.map(({ name, label, ...type }): FieldSpec =>
      type.fieldType === "link"
        ? { name, label, fieldType: "link", targetTableId: linkTargetId(targets, type.target) }
        : { name, label, fieldType: type.fieldType },
    );
    const planOf = (outcome: Outcome) => ({ op: { ...op, fields }, outcome });
    const invalid = invalidPaths({ name: this.name, label: this.label });
    if (invalid.length > 0) return planOf(zod(...invalid));
    const missing = fields.findIndex(
      (field) =>
        field.fieldType === "link" && !model.tables.some(({ id }) => id === field.targetTableId),
    );
    if (missing !== -1) return planOf(unknownAt("fields", missing, "targetTableId"));
    if (model.tables.some(({ name }) => name === op.name))
      return planOf(tableNameTakenRejection(op.name));
    return planOf(
      accepted(
        (applied) => {
          const result = createTableResult.parse(applied);
          model.tables.push({
            id: result.tableId,
            name: op.name,
            label: op.label,
            fields: fields.map((field, i): FieldModel => {
              const id = result.fieldIds[i];
              if (id === undefined) throw new Error("createTable returns one FieldId per Field");
              return { id, ...field };
            }),
            deletedFields: [],
            records: [],
          });
          return {
            inverse: { do: "deleteTable", tableId: result.tableId },
            touches: touches.table(result.tableId, op.name),
          };
        },
        (placeholderId) => ({
          tableId: placeholderId(),
          fieldIds: this.fields.map(() => placeholderId()),
        }),
      ),
    );
  }

  toString() {
    return `createTable(${JSON.stringify([this.name, this.label, this.fields])})`;
  }
}

class AddField implements Step<Model> {
  constructor(
    readonly target: number | null,
    readonly name: Tagged,
    readonly label: Tagged,
    readonly fieldType: FieldType,
    readonly linkTarget: number | null,
  ) {}

  plan(model: Model, targets: Model): Plan {
    const { id, table } = lookupTable(model, targets, this.target);
    const name = this.name.value;
    const label = this.label.value;
    const field: FieldSpec =
      this.fieldType === "link"
        ? { name, label, fieldType: "link", targetTableId: linkTargetId(targets, this.linkTarget) }
        : { name, label, fieldType: this.fieldType };
    const op = { type: "addField", tableId: id, ...field };
    const invalid = invalidPaths({ name: this.name, label: this.label });
    if (invalid.length > 0) return { op, outcome: zod(...invalid) };
    if (table === undefined) return { op, outcome: unknown };
    if (
      field.fieldType === "link" &&
      !model.tables.some((other) => other.id === field.targetTableId)
    ) {
      return { op, outcome: unknownAt("targetTableId") };
    }
    if (table.fields.some((other) => other.name === name)) {
      return { op, outcome: fieldNameTakenRejection(table.id, name) };
    }
    return {
      op,
      outcome: accepted(
        (applied) => {
          const { fieldId } = addFieldResult.parse(applied);
          table.fields.push({ id: fieldId, ...field });
          for (const record of table.records) record.values.set(fieldId, noValue(field));
          return {
            inverse: { do: "deleteField", tableId: table.id, fieldId },
            touches: touches.field(table.id, fieldId, name),
          };
        },
        (placeholderId) => ({ fieldId: placeholderId() }),
      ),
    };
  }

  toString() {
    return `addField(${JSON.stringify([this.target, this.name, this.label, this.fieldType, this.linkTarget])})`;
  }
}

class RenameTable implements Step<Model> {
  constructor(
    readonly target: number | null,
    readonly name: Tagged | null,
    readonly label: Tagged | null,
  ) {}

  plan(model: Model, targets: Model): Plan {
    const { id, table } = lookupTable(model, targets, this.target);
    const rename = renameOf(this.name, this.label);
    const op = { type: "renameTable", tableId: id, ...rename };
    const rejected = renameRejection(this.name, this.label);
    if (rejected !== undefined) return { op, outcome: rejected };
    if (table === undefined) return { op, outcome: unknown };
    if (
      rename.name !== undefined &&
      model.tables.some((other) => other !== table && other.name === rename.name)
    ) {
      return { op, outcome: tableNameTakenRejection(rename.name) };
    }
    return {
      op,
      outcome: accepted(() => {
        const inverse: Inverse = {
          do: "renameTable",
          tableId: table.id,
          name: table.name,
          label: table.label,
        };
        table.name = rename.name ?? table.name;
        table.label = rename.label ?? table.label;
        return { inverse, touches: touches.table(table.id, table.name) };
      }),
    };
  }

  toString() {
    return `renameTable(${JSON.stringify([this.target, this.name, this.label])})`;
  }
}

class RenameField implements Step<Model> {
  constructor(
    readonly target: number | null,
    readonly fieldTarget: number,
    readonly name: Tagged | null,
    readonly label: Tagged | null,
  ) {}

  plan(model: Model, targets: Model): Plan {
    const targetTable = pick(targets.tables, this.target);
    const id = pick(targetTable?.fields ?? [], this.fieldTarget)?.id ?? unknownFieldId(targets);
    const rename = renameOf(this.name, this.label);
    const op = { type: "renameField", fieldId: id, ...rename };
    const rejected = renameRejection(this.name, this.label);
    if (rejected !== undefined) return { op, outcome: rejected };
    const found = lookupField(model, id);
    if (found === undefined) return { op, outcome: unknown };
    const { table, field } = found;
    if (
      rename.name !== undefined &&
      table.fields.some((other) => other !== field && other.name === rename.name)
    ) {
      return { op, outcome: fieldNameTakenRejection(table.id, rename.name) };
    }
    return {
      op,
      outcome: accepted(() => {
        const inverse: Inverse = {
          do: "renameField",
          tableId: table.id,
          fieldId: field.id,
          name: field.name,
          label: field.label,
        };
        field.name = rename.name ?? field.name;
        field.label = rename.label ?? field.label;
        return { inverse, touches: touches.field(table.id, field.id, field.name) };
      }),
    };
  }

  toString() {
    return `renameField(${JSON.stringify([this.target, this.fieldTarget, this.name, this.label])})`;
  }
}

class DeleteTable implements Step<Model> {
  constructor(readonly target: number | null) {}

  plan(model: Model, targets: Model): Plan {
    const { id, table } = lookupTable(model, targets, this.target);
    const op = { type: "deleteTable", tableId: id };
    if (table === undefined) return { op, outcome: unknown };
    const holdings = linkFieldsInto(model, table.id);
    if (holdings.length > 0) {
      const naming = holdings.map(({ table, field }) => `${table.name}.${field.name}`);
      return { op, outcome: { by: "zod", paths: [["tableId"]], naming } };
    }
    return {
      op,
      outcome: accepted(() => {
        model.tables.splice(model.tables.indexOf(table), 1);
        model.deletedTables.push({ ...table, deletedSeq: model.nextSeq });
        return {
          inverse: { do: "restoreTable", tableId: table.id, name: table.name },
          touches: touches.table(table.id),
        };
      }),
    };
  }

  toString() {
    return `deleteTable(${JSON.stringify(this.target)})`;
  }
}

class DeleteField implements Step<Model> {
  constructor(readonly target: number | null) {}

  plan(model: Model, targets: Model): Plan {
    const fields = targets.tables.flatMap(({ fields }) => fields);
    const id = pick(fields, this.target)?.id ?? unknownFieldId(targets);
    const op = { type: "deleteField", fieldId: id };
    const found = lookupField(model, id);
    if (found === undefined) return { op, outcome: unknown };
    const { table, field } = found;
    return {
      op,
      outcome: accepted(() => {
        table.fields.splice(table.fields.indexOf(field), 1);
        table.deletedFields.push({ ...field, deletedSeq: model.nextSeq });
        return {
          inverse: { do: "restoreField", tableId: table.id, fieldId: field.id, name: field.name },
          touches: touches.field(table.id, field.id),
        };
      }),
    };
  }

  toString() {
    return `deleteField(${JSON.stringify(this.target)})`;
  }
}

type ValueCandidate = { input: unknown } & (
  | { accepted: true; stored: Value | null }
  | { accepted: false; at?: PropertyKey[]; unknownAt?: number }
);

const valid = (input: Value | null, stored: Value | null = input): ValueCandidate => ({
  input,
  accepted: true,
  stored,
});
const invalid = (input: unknown): ValueCandidate => ({ input, accepted: false });
const invalidAt = (input: unknown, ...at: PropertyKey[]): ValueCandidate => ({
  input,
  accepted: false,
  at,
});
const unknownLink = (input: RecordId[], at: number): ValueCandidate => ({
  input,
  accepted: false,
  unknownAt: at,
});

const valueCandidates: Record<
  ColumnFieldType,
  { valid: ValueCandidate[]; invalid: ValueCandidate[] }
> = {
  text: {
    valid: [null, "", "a", " A ", "\u{1f600}", "é"].map((value) => valid(value)),
    invalid: ["\ud800", 1, true].map(invalid),
  },
  number: {
    valid: [
      ...[null, 0, 1.5, -42, Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER].map((value) =>
        valid(value),
      ),
      valid(-0, 0),
    ],
    invalid: [Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, "1"].map(invalid),
  },
  checkbox: {
    valid: [null, true, false].map((value) => valid(value)),
    invalid: [1, 0, "true"].map(invalid),
  },
  date: {
    valid: [null, "2024-02-29", "0001-01-01", "9999-12-31"].map((value) => valid(value)),
    invalid: ["2023-02-29", "0000-01-01", "2024-1-1", 20240101].map(invalid),
  },
  url: {
    valid: [null, "https://example.com", "http://localhost:3000/a?b=1"].map((value) =>
      valid(value),
    ),
    invalid: ["", "example.com", "ftp://example.com", "https://user:pw@example.com", 1].map(
      invalid,
    ),
  },
  email: {
    valid: [null, "someone@example.com", "first+tag@example.co.uk"].map((value) => valid(value)),
    invalid: ["", "someone", "someone@localhost", " someone@example.com", 1].map(invalid),
  },
};

const linkCandidates = (records: RecordId[]) => {
  const [first, second] = records;
  const missing = recordId.parse(unknownId);
  return {
    valid: [
      valid(null, []),
      valid([]),
      ...(first === undefined ? [] : [valid([first])]),
      ...(second === undefined || first === undefined ? [] : [valid([second, first])]),
      ...(records.length > 2 ? [valid(records.toReversed())] : []),
    ],
    invalid: [
      invalid("1"),
      invalid(first ?? 1),
      invalidAt([first ?? 1, first ?? 1], 1),
      invalidAt([0], 0),
      unknownLink([missing], 0),
      ...(first === undefined ? [] : [unknownLink([first, missing], 1)]),
    ],
  };
};

const candidatesOf = (field: FieldModel, targets: Scope) =>
  field.fieldType === "link"
    ? linkCandidates(
        targets.tables.find(({ id }) => id === field.targetTableId)?.records.map(({ id }) => id) ??
          [],
      )
    : valueCandidates[field.fieldType];

type ValueChoice = { field: number; valid: boolean; candidate: number };
type Stated = "current" | "missing" | -2 | -1 | 1 | 2;

const unknownNameOf = (table: TableModel) =>
  ["a", "b", "c"].find((name) => !table.fields.some((field) => field.name === name)) ?? "id";

const valuesOf = (scope: Scope, targets: Scope, choices: ValueChoice[], unknownKey: boolean) => {
  const { table } = scope;
  const written = new Map<string, { field: FieldModel; candidate: ValueCandidate }>();
  for (const choice of choices) {
    const field = pick(table.fields, choice.field);
    if (field === undefined) continue;
    const { valid, invalid } = candidatesOf(field, targets);
    const candidate = pick(choice.valid ? valid : invalid, choice.candidate);
    if (candidate !== undefined) written.set(field.name, { field, candidate });
  }
  const entries = [...written.values()];
  const extra = unknownKey ? { [unknownNameOf(table)]: 1 } : {};
  const paths = [
    ...entries.flatMap(({ field, candidate }) =>
      candidate.accepted || candidate.unknownAt !== undefined
        ? []
        : [["values", field.name, ...(candidate.at ?? [])]],
    ),
    ...(unknownKey ? [["values"]] : []),
  ];
  return {
    values: {
      ...Object.fromEntries(entries.map(({ field, candidate }) => [field.name, candidate.input])),
      ...extra,
    },
    invalid: paths,
    rejection: paths.length > 0 ? zod(...paths) : undefined,
    missing: entries
      .toSorted((a, b) => table.fields.indexOf(a.field) - table.fields.indexOf(b.field))
      .flatMap(({ field, candidate }) => {
        const namesNoRecordIds =
          field.fieldType !== "link" || (!candidate.accepted && candidate.unknownAt === undefined);
        if (namesNoRecordIds) return [];
        const live = scope.tables.find(({ id }) => id === field.targetTableId)?.records ?? [];
        const ids = Array.isArray(candidate.input) ? candidate.input : [];
        const at = ids.findIndex((id) => !live.some((record) => record.id === id));
        return at === -1 ? [] : [unknownAt("values", field.name, at)];
      })[0],
    written: entries.map(({ field }) => field.id).toSorted((a, b) => a - b),
    write: (record: RecordModel) => {
      for (const { field, candidate } of entries) {
        if (candidate.accepted) record.values.set(field.id, candidate.stored);
      }
    },
  };
};

class CreateRecord implements Step<Scope> {
  constructor(
    readonly choices: ValueChoice[],
    readonly unknownKey: boolean,
  ) {}

  plan(scope: Scope, targets: Scope): Plan {
    const { table } = scope;
    const { values, rejection, missing, write } = valuesOf(
      scope,
      targets,
      this.choices,
      this.unknownKey,
    );
    const op = { type: "createRecord", values };
    if (rejection !== undefined) return { op, outcome: rejection };
    if (missing !== undefined) return { op, outcome: missing };
    return {
      op,
      outcome: accepted(
        (applied, { seq, at }) => {
          const { recordId, version } = createRecordResult.parse(applied);
          expect<number>(version).toBe(seq);
          const record: RecordModel = {
            id: recordId,
            version: seq,
            createdAt: at,
            updatedAt: at,
            values: new Map(table.fields.map((field) => [field.id, noValue(field)])),
          };
          write(record);
          table.records.push(record);
          return {
            inverse: {
              do: "deleteRecord",
              tableId: table.id,
              recordId: record.id,
              expectedVersion: seq,
            },
            touches: [],
          };
        },
        (placeholderId, seq) => ({ recordId: placeholderId(), version: seq }),
      ),
    };
  }

  toString() {
    return `createRecord(${JSON.stringify([this.choices, this.unknownKey])})`;
  }
}

const statedVersion = (stated: Stated, before: number) => {
  if (stated === "current") return before;
  if (stated === "missing") return undefined;
  return before + stated > 0 ? before + stated : before - stated;
};

class UpdateRecord implements Step<Scope> {
  constructor(
    readonly target: number | null,
    readonly stated: Stated,
    readonly choices: ValueChoice[],
    readonly unknownKey: boolean,
  ) {}

  plan(scope: Scope, targets: Scope): Plan {
    const { table } = scope;
    const before = pick(targets.table.records, this.target);
    const id = before?.id ?? recordId.parse(unknownId);
    const expectedVersion = statedVersion(this.stated, before?.version ?? 1);
    const { values, invalid, rejection, missing, written, write } = valuesOf(
      scope,
      targets,
      this.choices,
      this.unknownKey,
    );
    const op = {
      type: "updateRecord",
      recordId: id,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
      values,
    };
    if (expectedVersion === undefined) {
      return { op, outcome: zod(["expectedVersion"], ...invalid) };
    }
    if (rejection !== undefined) return { op, outcome: rejection };
    const record = table.records.find((record) => record.id === id);
    if (before === undefined || record === undefined) return { op, outcome: unknown };
    if (expectedVersion !== before.version) {
      return { op, outcome: { by: "version", recordId: id, version: before.version } };
    }
    if (missing !== undefined) return { op, outcome: missing };
    return {
      op,
      outcome: accepted(
        (applied, { seq, at }) => {
          expect(updateRecordResult.parse(applied)).toEqual<unknown>({ version: seq });
          const old: Values = written.map((fieldId) => [
            fieldId,
            record.values.get(fieldId) ?? null,
          ]);
          const { version, updatedAt } = record;
          write(record);
          record.version = seq;
          record.updatedAt = at;
          return {
            inverse: {
              do: "writeValues",
              tableId: table.id,
              recordId: id,
              expectedVersion: seq,
              version,
              updatedAt,
              values: old,
            },
            touches: [],
          };
        },
        (_, seq) => ({ version: seq }),
      ),
    };
  }

  toString() {
    return `updateRecord(${JSON.stringify([this.target, this.stated, this.choices, this.unknownKey])})`;
  }
}

const linkedBy = (scope: Scope, recordId: RecordId) => {
  const { table, deleting } = scope;
  const holder = firstHolder(
    scope,
    { tableId: table.id, recordId },
    (holding) =>
      holding.tableId === table.id &&
      (holding.recordId === recordId || deleting.includes(holding.recordId)),
  );
  return holder && recordTouch(holder.holding.table.id, holder.holdingRecord.id);
};

class DeleteRecord implements Step<Scope> {
  constructor(
    readonly target: number | null,
    readonly stated: Stated,
  ) {}

  recordIdIn(targets: Scope) {
    return pick(targets.table.records, this.target)?.id ?? recordId.parse(unknownId);
  }

  plan(scope: Scope, targets: Scope): Plan {
    const { table } = scope;
    const before = pick(targets.table.records, this.target);
    const id = this.recordIdIn(targets);
    const expectedVersion = statedVersion(this.stated, before?.version ?? 1);
    const op = {
      type: "deleteRecord",
      recordId: id,
      ...(expectedVersion === undefined ? {} : { expectedVersion }),
    };
    if (expectedVersion === undefined) return { op, outcome: zod(["expectedVersion"]) };
    const record = table.records.find((record) => record.id === id);
    if (before === undefined || record === undefined) return { op, outcome: unknown };
    if (expectedVersion !== before.version) {
      return { op, outcome: { by: "version", recordId: id, version: before.version } };
    }
    const holder = linkedBy(scope, id);
    if (holder !== undefined) {
      return { op, outcome: { by: "linked", recordId: id, touched: [holder] } };
    }
    return {
      op,
      outcome: accepted((applied) => {
        expect(applied).toEqual({});
        const { version, createdAt, updatedAt, values } = take(table.records, id);
        return {
          inverse: {
            do: "insertRecord",
            tableId: table.id,
            recordId: id,
            version,
            createdAt,
            updatedAt,
            values: [...values],
          },
          touches: [],
        };
      }),
    };
  }

  toString() {
    return `deleteRecord(${JSON.stringify([this.target, this.stated])})`;
  }
}

type Mode = {
  name: "apply" | "batch";
  run<M>(
    target: Target,
    model: M,
    steps: Step<M>[],
    options: Options,
    next: Next,
  ): Promise<Applied>;
  requests(ops: unknown[]): unknown[];
};

const oneByOne: Mode = {
  name: "apply",
  run: (target, model, [step], options, next) => {
    if (step === undefined) throw new Error("one by one applies exactly one Operation");
    return applyOne(target, step.plan(model, model), options, next);
  },
  requests: (ops) => ops,
};

const asBatch: Mode = { name: "batch", run: applyBatch, requests: (ops) => [batchOf(ops)] };

const handleOf = async (real: Real, id: TableId) => {
  const known = real.handles.get(id);
  if (known !== undefined) return known;
  const handle = await real.doc.table(id);
  real.handles.set(id, handle);
  return handle;
};

const storedValueOf = (record: RecordModel, field: FieldModel) => {
  const value = record.values.get(field.id);
  if (value === undefined) throw new Error("the model holds a Value or no Value for every Field");
  return value;
};

const metadataOf = ({ id, name, label, fields }: TableModel) => ({ id, name, label, fields });

const expectStaleWriteRefused = async (handle: Table, { id, version }: RecordModel) => {
  const expectedVersion = version > 1 ? version - 1 : version + 1;
  expectRejection(
    await rejectionOf(() =>
      untyped(handle).apply({ type: "updateRecord", recordId: id, expectedVersion, values: {} }),
    ),
    { by: "version", recordId: id, version },
  );
};

const readOf = (table: TableModel, record: RecordModel) => ({
  id: record.id,
  version: record.version,
  created_at: new Date(record.createdAt).toISOString(),
  updated_at: new Date(record.updatedAt).toISOString(),
  ...Object.fromEntries(table.fields.map((field) => [field.name, storedValueOf(record, field)])),
});

const expectConformance = async (model: Model, real: Real) => {
  const schema = await real.doc.schema();
  expect(schema).toEqual<unknown>({
    revision: model.revision,
    tables: model.tables.map(metadataOf),
  });
  expect(await real.doc.checkInvariants()).toEqual([]);
  for (const table of model.tables) {
    const handle = await handleOf(real, table.id);
    const engine = await handle.recordSchema();
    const client = recordSchemaOf(schema.tables.find(({ id }) => id === table.id)?.fields ?? []);
    const latest = table.records.toSorted((a, b) => b.version - a.version)[0];
    if (latest !== undefined) await expectStaleWriteRefused(handle, latest);
    for (const record of table.records) {
      const read = await handle.read(record.id);
      expect(read).toEqual<unknown>(readOf(table, record));
      expect(engine.parse(read)).toEqual(read);
      expect(client.parse(read)).toEqual(read);
    }
  }
};

const readKnown = async (doc: Document, key: string) => {
  const [table, record] = key.split(":").map(Number);
  try {
    return await (await doc.table(tableId.parse(table))).read(recordId.parse(record));
  } catch (error) {
    if (error instanceof UnknownIdError) return "unknown";
    throw error;
  }
};

const snapshotOf = async (real: Real): Promise<Snapshot> => ({
  schema: await real.doc.schema(),
  records: Object.fromEntries(
    await sequentially(real.known, async (key): Promise<[string, unknown]> => [
      key,
      await readKnown(real.doc, key),
    ]),
  ),
});

const uniqueTouches = (all: Touch[]) =>
  all.filter((touch, index) => all.findIndex((t) => touchKey(t) === touchKey(touch)) === index);

const nextOf = (model: Model): Next => ({
  seq: model.nextSeq,
  at: Math.max(model.clock, model.lastAt),
});

const journal = (model: Model, applied: Journaled) => {
  if (applied === undefined) return;
  expect(applied.seq).toBe(model.nextSeq);
  model.lastAt = nextOf(model).at;
  if (applied.schema) model.revision += 1;
  expect(applied.revision).toBe(applied.viaDocument ? model.revision : undefined);
  model.journal.push({
    seq: applied.seq,
    ...(applied.undoes === undefined ? {} : { undoes: applied.undoes }),
    schema: applied.schema,
    inverse: applied.effects.map(({ inverse }) => inverse).toReversed(),
    touches: uniqueTouches(applied.effects.flatMap(({ touches }) => touches)),
  });
  model.nextSeq += 1;
};

const staleRevisions = (revision: number) => [
  revision + 1,
  ...(revision > 0 ? [revision - 1] : []),
];

const expectStaleRevisionRefused = async (model: Model, real: Real) => {
  const refused: Rejection = { by: "revision", revision: model.revision };
  for (const expectedRevision of staleRevisions(model.revision)) {
    const options = { expectedRevision };
    const writes = [
      () =>
        untyped(real.doc).apply(
          { type: "createTable", name: "z", label: "Z", fields: [] },
          options,
        ),
      ...model.journal.slice(-1).map(
        ({ seq }) =>
          () =>
            untyped(real.doc).apply({ type: "undo", seq }, options),
      ),
      ...[...real.handles.values()].map(
        (handle) => () => untyped(handle).apply({ type: "createRecord", values: {} }, options),
      ),
      ...[...real.handles.values()].map(
        (handle) => () =>
          untypedQuery(handle).query({ page: { index: 0, size: 1 }, expectedRevision }),
      ),
    ];
    for (const write of writes) expectRejection(await rejectionOf(write), refused);
  }
  expect(await snapshotOf(real)).toEqual(real.current);
};

abstract class Command implements fc.AsyncCommand<Model, Real> {
  constructor(readonly expectsRevision: boolean) {}

  check(_: Readonly<Model>) {
    return true;
  }

  async run(model: Model, real: Real) {
    const options = this.expectsRevision ? { expectedRevision: model.revision } : undefined;
    const applied = await this.act(model, real, options);
    journal(model, applied);
    if (applied !== undefined) real.before.set(applied.seq, real.current);
    await expectConformance(model, real);
    for (const table of [...model.tables, ...model.deletedTables]) {
      for (const record of table.records) real.known.add(`${table.id}:${record.id}`);
    }
    real.current = await snapshotOf(real);
    await expectStaleRevisionRefused(model, real);
  }

  protected abstract act(model: Model, real: Real, options: Options): Promise<Journaled>;

  protected expecting() {
    return this.expectsRevision ? ", expectedRevision" : "";
  }

  abstract toString(): string;
}

class SchemaOperations extends Command {
  constructor(
    readonly steps: Step<Model>[],
    readonly mode: Mode,
    expectsRevision = false,
  ) {
    super(expectsRevision);
  }

  protected async act(model: Model, real: Real, options: Options): Promise<Journaled> {
    const applied = await this.mode.run(
      untyped(real.doc),
      model,
      this.steps,
      options,
      nextOf(model),
    );
    return applied && { ...applied, schema: true, viaDocument: true };
  }

  toString() {
    return `${this.mode.name}(${this.steps.join(", ")}${this.expecting()})`;
  }
}

class RecordOperations extends Command {
  constructor(
    readonly target: number | null,
    readonly steps: Step<Scope>[],
    readonly mode: Mode,
    expectsRevision = false,
  ) {
    super(expectsRevision);
  }

  protected async act(model: Model, real: Real, options: Options): Promise<Journaled> {
    const table = pick(model.tables, this.target);
    if (table !== undefined) {
      const handle = untyped(await handleOf(real, table.id));
      const before: Scope = { tables: model.tables, table, deleting: [] };
      const deleting = this.steps.flatMap((step) =>
        step instanceof DeleteRecord ? [step.recordIdIn(before)] : [],
      );
      const scope: Scope = { ...before, deleting };
      const applied = await this.mode.run(handle, scope, this.steps, options, nextOf(model));
      return applied && { ...applied, schema: false, viaDocument: false };
    }
    const stale = [...real.handles].find(([id]) => !model.tables.some((table) => table.id === id));
    if (stale === undefined) {
      expect(await rejectionOf(() => real.doc.table(unknownTableId(model)))).toBeInstanceOf(
        UnknownIdError,
      );
      return undefined;
    }
    const [id, handle] = stale;
    const deleted: TableModel = {
      id,
      name: "",
      label: "",
      fields: [],
      deletedFields: [],
      records: [],
    };
    const scope: Scope = { tables: [], table: deleted, deleting: [] };
    const ops = this.steps.map((step) => step.plan(scope, scope).op);
    for (const op of this.mode.requests(ops)) {
      expectRejection(await rejectionOf(() => untyped(handle).apply(op, options)), unknown);
    }
    return undefined;
  }

  toString() {
    return `table(${JSON.stringify(this.target)}).${this.mode.name}(${this.steps.join(", ")}${this.expecting()})`;
  }
}

type QueryChoice = { field: number; op: number; value: number };
type SortChoice = { field: number; desc: boolean };
type Operand = {
  name: string;
  operators: Record<string, unknown>;
  values: (op: string) => unknown[];
};

const storedValues = (type: ColumnFieldType) =>
  valueCandidates[type].valid.flatMap((candidate) =>
    candidate.accepted && candidate.stored !== null ? [candidate.stored] : [],
  );

const containedText = (type: ColumnFieldType) => [
  ...new Set(
    storedValues(type).flatMap((value) =>
      typeof value === "string" ? [...value].filter((c) => c !== "") : [],
    ),
  ),
  "zz",
];

const operandsOf = (model: Model, table: TableModel): Operand[] => {
  const ids = table.records.map(({ id }) => id);
  const times = (key: "createdAt" | "updatedAt") => [
    ...table.records.map((record) => new Date(record[key]).toISOString()),
    new Date(startReading).toISOString(),
  ];
  return [
    ...table.fields.map((field): Operand => {
      if (field.fieldType === "link") {
        const targets = model.tables.find(({ id }) => id === field.targetTableId)?.records ?? [];
        return {
          name: field.name,
          operators: operators.link,
          values: () => [...targets.map(({ id }) => id), unknownId],
        };
      }
      const type = field.fieldType;
      return {
        name: field.name,
        operators: operators[type],
        values: (op) => (op === "contains" ? containedText(type) : storedValues(type)),
      };
    }),
    {
      name: "id",
      operators: engineOperators.id,
      values: () => [[], ids.slice(0, 1), ids.toReversed(), [unknownId]],
    },
    { name: "created_at", operators: engineOperators.created_at, values: () => times("createdAt") },
    { name: "updated_at", operators: engineOperators.updated_at, values: () => times("updatedAt") },
  ];
};

type QueryChoices = {
  conditions: QueryChoice[];
  sort: SortChoice[];
  page: { index: number; size: number };
};

const plannedQueryOf = (model: Model, table: TableModel, choices: QueryChoices) => {
  const operands = operandsOf(model, table);
  const filter = choices.conditions.flatMap(({ field, op, value }): ModelCondition[] => {
    const operand = pick(operands, field);
    const chosen = pick(Object.keys(operand?.operators ?? {}), op);
    if (operand === undefined || chosen === undefined) return [];
    if (chosen === "isEmpty") return [{ field: operand.name, op: chosen }];
    const given = pick(operand.values(chosen), value);
    return given === undefined ? [] : [{ field: operand.name, op: chosen, value: given }];
  });
  const sortable = [
    ...table.fields.filter(({ fieldType }) => fieldType !== "link").map(({ name }) => name),
    "id",
    "created_at",
    "updated_at",
  ];
  const keys = choices.sort.flatMap(({ field, desc }) => {
    const name = pick(sortable, field);
    return name === undefined ? [] : [{ field: name, desc }];
  });
  const sort = keys.filter(
    ({ field }, index) => keys.findIndex((k) => k.field === field) === index,
  );
  return { filter, sort, page: choices.page };
};

class QueryRecords extends Command {
  constructor(
    readonly target: number | null,
    readonly queries: QueryChoices[],
    expectsRevision = false,
  ) {
    super(expectsRevision);
  }

  protected async act(model: Model, real: Real, options: Options): Promise<Journaled> {
    const table = pick(model.tables, this.target);
    if (table === undefined) {
      const stale = [...real.handles].find(([id]) => !model.tables.some((t) => t.id === id));
      if (stale !== undefined) {
        const [, handle] = stale;
        expectRejection(
          await rejectionOf(() => untypedQuery(handle).query({ page: { index: 0, size: 1 } })),
          unknown,
        );
      }
      return undefined;
    }
    const handle = await handleOf(real, table.id);
    const records = table.records.map((record) => readOf(table, record));
    for (const choices of this.queries) {
      const query = plannedQueryOf(model, table, choices);
      const result = await untypedQuery(handle).query({ ...query, ...options });
      expect({ query, result }).toEqual<unknown>({
        query,
        result: { ...expectedQuery(records, query), revision: model.revision },
      });
    }
    return undefined;
  }

  toString() {
    return `table(${JSON.stringify(this.target)}).query(${JSON.stringify(this.queries)}${this.expecting()})`;
  }
}

class Reopen extends Command {
  constructor() {
    super(false);
  }

  protected async act(_: Model, real: Real) {
    await real.doc.close();
    real.doc = await openDocument(real.path, { clock: () => real.clock.reading });
    real.handles.clear();
    return undefined;
  }

  toString() {
    return "reopen";
  }
}

class Tick extends Command {
  constructor(readonly by: number) {
    super(false);
  }

  protected act(model: Model, real: Real) {
    model.clock += this.by;
    real.clock.reading = model.clock;
    return Promise.resolve(undefined);
  }

  toString() {
    return `tick(${this.by})`;
  }
}

const touchesOfInverse = (inverse: Inverse): Touch[] => {
  switch (inverse.do) {
    case "deleteTable":
      return touches.table(inverse.tableId);
    case "restoreTable":
    case "renameTable":
      return touches.table(inverse.tableId, inverse.name);
    case "deleteField":
      return touches.field(inverse.tableId, inverse.fieldId);
    case "restoreField":
    case "renameField":
      return touches.field(inverse.tableId, inverse.fieldId, inverse.name);
    case "writeValues":
    case "deleteRecord":
    case "insertRecord":
      return [];
  }
};

type Requirement = Extract<Touch, { kind: "table" | "field" }>;

const requirementsOf = (inverse: Inverse): Requirement[] => {
  switch (inverse.do) {
    case "deleteTable":
    case "restoreTable":
    case "renameTable":
      return [];
    case "writeValues":
      return [
        { kind: "table", tableId: inverse.tableId },
        ...inverse.values.map(([fieldId]): Requirement => ({
          kind: "field",
          tableId: inverse.tableId,
          fieldId,
        })),
      ];
    case "deleteField":
    case "restoreField":
    case "renameField":
    case "deleteRecord":
    case "insertRecord":
      return [{ kind: "table", tableId: inverse.tableId }];
  }
};

const isLive = (model: Model, requirement: Requirement) => {
  const table = model.tables.find(({ id }) => id === requirement.tableId);
  if (requirement.kind === "table") return table !== undefined;
  return table?.fields.some(({ id }) => id === requirement.fieldId) === true;
};

const inTable = (container: Touch, touch: Touch) =>
  container.kind === "table" && "tableId" in touch && touch.tableId === container.tableId;

const blockedBy = (touch: Touch) => (inverse: Inverse) =>
  touchesOfInverse(inverse).some(
    (need) =>
      touchKey(need) === touchKey(touch) || (inverse.do === "deleteTable" && inTable(need, touch)),
  );

const liveTable = (model: Model, id: TableId) => {
  const table = model.tables.find((table) => table.id === id);
  if (table === undefined) throw new Error(`the model has no live Table ${id}`);
  return table;
};

const take = <T extends { id: number }>(items: T[], id: number) => {
  const index = items.findIndex((item) => item.id === id);
  const [item] = index === -1 ? [] : items.splice(index, 1);
  if (item === undefined) throw new Error(`the model has no ${id} to take`);
  return item;
};

const fieldOf = ({ id, name, label, ...type }: Deleted<FieldModel>): FieldModel =>
  type.fieldType === "link"
    ? { id, name, label, fieldType: "link", targetTableId: type.targetTableId }
    : { id, name, label, fieldType: type.fieldType };

const runInverse = (model: Model, inverse: Inverse): Inverse => {
  switch (inverse.do) {
    case "deleteTable": {
      const table = take(model.tables, inverse.tableId);
      model.deletedTables.push({ ...table, deletedSeq: model.nextSeq });
      return { do: "restoreTable", tableId: table.id, name: table.name };
    }
    case "restoreTable": {
      const { id, name, label, fields, deletedFields, records } = take(
        model.deletedTables,
        inverse.tableId,
      );
      model.tables.push({ id, name, label, fields, deletedFields, records });
      model.tables.sort(byId);
      return { do: "deleteTable", tableId: id };
    }
    case "renameTable": {
      const table = liveTable(model, inverse.tableId);
      const { name, label } = table;
      Object.assign(table, { name: inverse.name, label: inverse.label });
      return { ...inverse, name, label };
    }
    case "deleteField": {
      const table = liveTable(model, inverse.tableId);
      const field = take(table.fields, inverse.fieldId);
      table.deletedFields.push({ ...field, deletedSeq: model.nextSeq });
      return { do: "restoreField", tableId: table.id, fieldId: field.id, name: field.name };
    }
    case "restoreField": {
      const table = liveTable(model, inverse.tableId);
      const field = fieldOf(take(table.deletedFields, inverse.fieldId));
      table.fields.push(field);
      table.fields.sort(byId);
      for (const record of table.records) {
        if (!record.values.has(field.id)) record.values.set(field.id, noValue(field));
      }
      return { do: "deleteField", tableId: table.id, fieldId: field.id };
    }
    case "renameField": {
      const field = liveTable(model, inverse.tableId).fields.find(
        ({ id }) => id === inverse.fieldId,
      );
      if (field === undefined) throw new Error(`the model has no live Field ${inverse.fieldId}`);
      const { name, label } = field;
      Object.assign(field, { name: inverse.name, label: inverse.label });
      return { ...inverse, name, label };
    }
    case "writeValues": {
      const record = liveTable(model, inverse.tableId).records.find(
        ({ id }) => id === inverse.recordId,
      );
      if (record === undefined) throw new Error(`the model has no Record ${inverse.recordId}`);
      const old: Values = inverse.values.map(([fieldId]) => [
        fieldId,
        record.values.get(fieldId) ?? null,
      ]);
      const { updatedAt } = record;
      for (const [fieldId, value] of inverse.values) record.values.set(fieldId, value);
      record.version = inverse.version;
      record.updatedAt = inverse.updatedAt;
      return {
        ...inverse,
        expectedVersion: inverse.version,
        version: inverse.expectedVersion,
        updatedAt,
        values: old,
      };
    }
    case "deleteRecord": {
      const table = liveTable(model, inverse.tableId);
      const { id, version, createdAt, updatedAt, values } = take(table.records, inverse.recordId);
      return {
        do: "insertRecord",
        tableId: table.id,
        recordId: id,
        version,
        createdAt,
        updatedAt,
        values: [...values],
      };
    }
    case "insertRecord": {
      const table = liveTable(model, inverse.tableId);
      const values = new Map(inverse.values);
      for (const field of [...table.fields, ...table.deletedFields]) {
        if (!values.has(field.id)) values.set(field.id, noValue(field));
      }
      const { recordId: id, version, createdAt, updatedAt } = inverse;
      table.records.push({ id, version, createdAt, updatedAt, values });
      return {
        do: "deleteRecord",
        tableId: table.id,
        recordId: inverse.recordId,
        expectedVersion: inverse.version,
      };
    }
  }
};

const conflict = (seq: number, touched: Touch[]): Rejection => ({ by: "conflict", seq, touched });

const versionConflict = (
  model: Model,
  target: number,
  later: Entry[],
  inverse: Inverse,
): Rejection | undefined => {
  if (inverse.do === "deleteTable" || inverse.do === "deleteField") {
    const changed = liveTable(model, inverse.tableId).records.filter(
      ({ version }) => version > target,
    );
    const latest = changed.toSorted((a, b) => b.version - a.version)[0]?.version;
    if (latest === undefined) return undefined;
    return conflict(
      latest,
      changed
        .filter(({ version }) => version === latest)
        .map(({ id }) => recordTouch(inverse.tableId, id)),
    );
  }
  if (!("recordId" in inverse)) return undefined;
  const { tableId, recordId } = inverse;
  const version = liveTable(model, tableId).records.find(({ id }) => id === recordId)?.version;
  if (version === ("expectedVersion" in inverse ? inverse.expectedVersion : undefined)) {
    return undefined;
  }
  const changer = later.find((entry) =>
    entry.inverse.some(
      (other) => "recordId" in other && other.tableId === tableId && other.recordId === recordId,
    ),
  );
  if (changer === undefined) throw new Error("only a later entry changes what undo restores");
  return conflict(changer.seq, [recordTouch(tableId, recordId)]);
};

const blame = (later: Entry[], matches: (inverse: Inverse) => boolean) => {
  const entry = later.find(({ inverse }) => inverse.some(matches));
  if (entry === undefined) throw new Error("only a later entry is in the way of a Link on undo");
  return entry.seq;
};

const isRecordOf = (inverse: Inverse, tableId: TableId, recordId: RecordId) =>
  "recordId" in inverse && inverse.tableId === tableId && inverse.recordId === recordId;

const missingIn = (model: Model, tableId: TableId, ids: readonly RecordId[]) => {
  const target = model.tables.find(({ id }) => id === tableId);
  return ids.find((id) => !target?.records.some((record) => record.id === id));
};

const linksOf = (record: RecordModel, field: FieldModel) => {
  const value = record.values.get(field.id);
  return Array.isArray(value) ? value : [];
};

type RecordKey = { tableId: TableId; recordId: RecordId };

type Alongside = (record: RecordKey) => boolean;

const alongside =
  (entry: Entry, does: "deleteRecord" | "insertRecord"): Alongside =>
  ({ tableId, recordId }) =>
    entry.inverse.some((inverse) => inverse.do === does && isRecordOf(inverse, tableId, recordId));

const firstHolder = (
  { tables }: { tables: readonly TableModel[] },
  { tableId, recordId }: RecordKey,
  deletedAlongside: Alongside,
) => {
  const holdings = liveLinkFields({ tables })
    .filter(({ field }) => field.targetTableId === tableId)
    .toSorted((a, b) => a.table.id - b.table.id || a.field.id - b.field.id);
  for (const holding of holdings) {
    const holdingRecord = holding.table.records
      .filter((record) => linksOf(record, holding.field).includes(recordId))
      .filter((record) => !deletedAlongside({ tableId: holding.table.id, recordId: record.id }))
      .toSorted(byId)[0];
    if (holdingRecord !== undefined) return { holding, holdingRecord };
  }
  return undefined;
};

const holdingRecordConflict = (
  model: Model,
  later: Entry[],
  record: RecordKey,
  deletedAlongside: Alongside,
) => {
  const holder = firstHolder(model, record, deletedAlongside);
  if (holder === undefined) return undefined;
  const { table, field } = holder.holding;
  const { id } = holder.holdingRecord;
  const seq = blame(
    later,
    (inverse) => wroteLink(table.id, id, field.id)(inverse) || madeLive(table.id, field)(inverse),
  );
  return conflict(seq, [recordTouch(table.id, id)]);
};

const removedRecord = (tableId: TableId, recordId: RecordId) => (inverse: Inverse) =>
  (inverse.do === "insertRecord" && isRecordOf(inverse, tableId, recordId)) ||
  (inverse.do === "restoreTable" && inverse.tableId === tableId);

const wroteLink = (tableId: TableId, recordId: RecordId, fieldId: FieldId) => (inverse: Inverse) =>
  isRecordOf(inverse, tableId, recordId) &&
  ((inverse.do === "writeValues" && inverse.values.some(([id]) => id === fieldId)) ||
    inverse.do === "deleteRecord");

const madeLive = (tableId: TableId, field: FieldModel) => (inverse: Inverse) =>
  (inverse.do === "deleteField" && inverse.fieldId === field.id) ||
  (inverse.do === "deleteTable" && inverse.tableId === tableId);

const goneRecordConflict = (
  later: Entry[],
  holding: { tableId: TableId; field: LinkFieldModel },
  holdingRecordIds: readonly RecordId[],
  recordId: RecordId,
) => {
  const tableId = holding.field.targetTableId;
  const remover = later.find(({ inverse }) => inverse.some(removedRecord(tableId, recordId)));
  if (remover !== undefined) return conflict(remover.seq, [recordTouch(tableId, recordId)]);
  const enabler = later.find(({ inverse }) =>
    inverse.some(madeLive(holding.tableId, holding.field)),
  );
  if (enabler !== undefined) {
    return conflict(enabler.seq, touches.field(holding.tableId, holding.field.id));
  }
  for (const { seq, inverse } of later) {
    const holdingRecordId = holdingRecordIds.find((id) =>
      inverse.some(wroteLink(holding.tableId, id, holding.field.id)),
    );
    if (holdingRecordId !== undefined) {
      return conflict(seq, [recordTouch(holding.tableId, holdingRecordId)]);
    }
  }
  throw new Error("only a later entry is in the way of a Link to a gone Record");
};

const goneTargetConflict = (
  model: Model,
  later: Entry[],
  { tableId, recordId }: RecordKey,
  values: Values,
  restoredAlongside: Alongside,
) => {
  const written = new Map(values);
  for (const field of liveTable(model, tableId).fields.filter(isLinkModel)) {
    const value = written.get(field.id);
    if (!Array.isArray(value)) continue;
    const restored = value.filter(
      (id) => !restoredAlongside({ tableId: field.targetTableId, recordId: id }),
    );
    const gone = missingIn(model, field.targetTableId, restored);
    if (gone !== undefined) return goneRecordConflict(later, { tableId, field }, [recordId], gone);
  }
  return undefined;
};

const restoredLinksConflict = (
  model: Model,
  later: Entry[],
  { id: holdingTableId, records }: { id: TableId; records: RecordModel[] },
  fields: FieldModel[],
) => {
  for (const field of fields.filter(isLinkModel)) {
    const tableId = field.targetTableId;
    if (!model.tables.some(({ id }) => id === tableId)) {
      const seq = blame(
        later,
        (inverse) => inverse.do === "restoreTable" && inverse.tableId === tableId,
      );
      return conflict(seq, [{ kind: "table", tableId }]);
    }
    const linked = records.toSorted(byId).flatMap((record) => linksOf(record, field));
    const gone = missingIn(model, tableId, linked);
    if (gone !== undefined) {
      const holdingRecordIds = records
        .filter((record) => linksOf(record, field).includes(gone))
        .toSorted(byId)
        .map(({ id }) => id);
      return goneRecordConflict(later, { tableId: holdingTableId, field }, holdingRecordIds, gone);
    }
  }
  return undefined;
};

const linkedTableConflict = (model: Model, later: Entry[], tableId: TableId) => {
  const holdings = linkFieldsInto(model, tableId);
  if (holdings.length === 0) return undefined;
  for (const { seq, inverse } of later) {
    const enabled = holdings.filter(({ table, field }) => inverse.some(madeLive(table.id, field)));
    if (enabled.length > 0) {
      return conflict(
        seq,
        enabled.flatMap(({ table, field }) => touches.field(table.id, field.id)),
      );
    }
  }
  throw new Error("only a later entry makes a Link Field into the Table live");
};

const linkConflict = (
  model: Model,
  later: Entry[],
  entry: Entry,
  inverse: Inverse,
): Rejection | undefined => {
  switch (inverse.do) {
    case "deleteTable":
      return linkedTableConflict(model, later, inverse.tableId);
    case "restoreTable": {
      const table = model.deletedTables.find(({ id }) => id === inverse.tableId);
      if (table === undefined) throw new Error(`the model has no deleted Table ${inverse.tableId}`);
      const fields = table.fields.filter(
        (field) => !isLinkModel(field) || field.targetTableId !== table.id,
      );
      return restoredLinksConflict(model, later, table, fields);
    }
    case "restoreField": {
      const table = liveTable(model, inverse.tableId);
      const field = table.deletedFields.find(({ id }) => id === inverse.fieldId);
      if (field === undefined) throw new Error(`the model has no deleted Field ${inverse.fieldId}`);
      return restoredLinksConflict(model, later, table, [field]);
    }
    case "writeValues":
    case "insertRecord":
      return goneTargetConflict(
        model,
        later,
        inverse,
        inverse.values,
        alongside(entry, "insertRecord"),
      );
    case "deleteRecord":
      return holdingRecordConflict(model, later, inverse, alongside(entry, "deleteRecord"));
    case "renameTable":
    case "deleteField":
    case "renameField":
      return undefined;
  }
};

const planUndo = (
  model: Model,
  target: number,
): Rejection | { next: Model; effects: Effect[]; schema: boolean } => {
  const entry = model.journal.find(({ seq }) => seq === target);
  if (entry === undefined) return { by: "unknownId", kind: "seq" };
  const standsUndone = (seq: number): boolean =>
    model.journal.some((entry) => entry.undoes === seq && !standsUndone(entry.seq));
  const later = model.journal
    .filter(({ seq }) => seq > target)
    .filter(({ seq, undoes }) => !standsUndone(seq) && !(undoes !== undefined && undoes > target))
    .toReversed();
  for (const { seq, touches } of later) {
    const touched = touches.filter((touch) => entry.inverse.some(blockedBy(touch)));
    if (touched.length > 0) return conflict(seq, touched);
  }
  const next = structuredClone(model);
  const effects: Effect[] = [];
  for (const inverse of entry.inverse) {
    for (const requirement of requirementsOf(inverse)) {
      if (isLive(next, requirement)) continue;
      const remover = later.find(({ touches }) =>
        touches.some((touch) => touchKey(touch) === touchKey(requirement)),
      );
      if (remover === undefined) throw new Error("only a later entry removes what undo needs");
      return conflict(remover.seq, [requirement]);
    }
    const refused =
      inverse.do === "deleteTable"
        ? (linkConflict(next, later, entry, inverse) ??
          versionConflict(next, target, later, inverse))
        : (versionConflict(next, target, later, inverse) ??
          linkConflict(next, later, entry, inverse));
    if (refused !== undefined) return refused;
    effects.push({ inverse: runInverse(next, inverse), touches: touchesOfInverse(inverse) });
  }
  return { next, effects, schema: entry.schema };
};

class Undo extends Command {
  constructor(
    readonly target: number | null,
    readonly latest: boolean,
    expectsRevision = false,
  ) {
    super(expectsRevision);
  }

  override check(model: Readonly<Model>) {
    return this.target === null && !this.latest ? true : model.journal.length > 0;
  }

  protected async act(model: Model, real: Real, options: Options): Promise<Journaled> {
    const entries = model.journal.toReversed();
    const entry = this.latest ? entries[0] : pick(entries, this.target);
    const target = entry?.seq ?? model.pruned.seqs.at(-1) ?? model.nextSeq;
    const op = { type: "undo", seq: target };
    const planned = planUndo(model, target);
    if ("by" in planned) {
      expectRejection(await rejectionOf(() => untyped(real.doc).apply(op, options)), planned);
      return undefined;
    }
    const applied = appliedOf(await untyped(real.doc).apply(op, options));
    expect(applied.result).toEqual({});
    Object.assign(model, planned.next);
    if (this.latest) await this.expectBefore(real, target);
    return {
      seq: applied.seq,
      revision: applied.revision,
      effects: planned.effects,
      undoes: target,
      schema: planned.schema,
      viaDocument: true,
    };
  }

  private async expectBefore(real: Real, target: number) {
    const before = real.before.get(target);
    if (before === undefined) throw new Error(`no snapshot before ${target}`);
    const now = await snapshotOf(real);
    expect(now).toEqual({
      schema: { ...before.schema, revision: now.schema.revision },
      records: {
        ...Object.fromEntries(Object.keys(now.records).map((key) => [key, "unknown"])),
        ...before.records,
      },
    });
  }

  toString() {
    const undo = this.latest ? "undoLatest" : `undo(${JSON.stringify(this.target)}`;
    return this.latest ? `${undo}(${this.expecting().slice(2)})` : `${undo}${this.expecting()})`;
  }
}

class Prune extends Command {
  constructor(readonly keepLast: number) {
    super(false);
  }

  protected async act(model: Model, real: Real) {
    await real.doc.prune({ keepLast: this.keepLast });
    const dropped = model.journal.length - Math.min(this.keepLast, model.journal.length);
    model.pruned.seqs.push(...model.journal.splice(0, dropped).map(({ seq }) => seq));
    const kept = new Set(model.journal.map(({ seq }) => seq));
    for (const table of model.deletedTables.filter(({ deletedSeq }) => !kept.has(deletedSeq))) {
      take(model.deletedTables, table.id);
      model.pruned.tableIds.push(table.id);
      model.pruned.fieldIds.push(...[...table.fields, ...table.deletedFields].map(({ id }) => id));
    }
    for (const table of [...model.tables, ...model.deletedTables]) {
      for (const field of table.deletedFields.filter(({ deletedSeq }) => !kept.has(deletedSeq))) {
        take(table.deletedFields, field.id);
        model.pruned.fieldIds.push(field.id);
      }
    }
    return undefined;
  }

  toString() {
    return `prune(${this.keepLast})`;
  }
}

const fieldNameArb = fc.constantFrom("a", "b", "c");
const fieldLabelArb = fc.constantFrom("A", "B");

const fieldsArb = fc.uniqueArray(
  fc.oneof(
    {
      arbitrary: fc.record({
        name: fieldNameArb,
        label: fieldLabelArb,
        fieldType: columnFieldTypeArb,
      }),
      weight: 3,
    },
    fc.record({
      name: fieldNameArb,
      label: fieldLabelArb,
      fieldType: fc.constant("link" as const),
      target: targetArb,
    }),
  ),
  { selector: ({ name }) => name, maxLength: 3 },
);

const schemaStepArb: fc.Arbitrary<Step<Model>> = fc.oneof(
  {
    arbitrary: fc
      .tuple(nameArb, labelArb, fieldsArb)
      .map(([name, label, fields]) => new CreateTable(name, label, fields)),
    weight: 3,
  },
  {
    arbitrary: fc
      .tuple(targetArb, nameArb, labelArb, fieldTypeArb, targetArb)
      .map(
        ([target, name, label, type, linkTarget]) =>
          new AddField(target, name, label, type, linkTarget),
      ),
    weight: 2,
  },
  fc
    .tuple(targetArb, renamedArb(nameArb), renamedArb(labelArb))
    .map(([target, name, label]) => new RenameTable(target, name, label)),
  fc
    .tuple(targetArb, fc.nat(), renamedArb(nameArb), renamedArb(labelArb))
    .map(([target, field, name, label]) => new RenameField(target, field, name, label)),
  targetArb.map((target) => new DeleteTable(target)),
  targetArb.map((target) => new DeleteField(target)),
);

const valuesArb = fc.tuple(
  fc.array(fc.record({ field: fc.nat(), valid: mostly(true), candidate: fc.nat() }), {
    maxLength: 3,
  }),
  mostly(false),
);

const statedArb = fc.oneof(
  { arbitrary: fc.constant<Stated>("current"), weight: 8 },
  { arbitrary: fc.constantFrom<Stated>(-2, -1, 1, 2), weight: 1 },
  { arbitrary: fc.constant<Stated>("missing"), weight: 1 },
);

const recordStepArb: fc.Arbitrary<Step<Scope>> = fc.oneof(
  valuesArb.map(([choices, unknownKey]) => new CreateRecord(choices, unknownKey)),
  fc
    .tuple(fc.option(fc.nat(), { freq: 8 }), statedArb)
    .map(([target, stated]) => new DeleteRecord(target, stated)),
  fc
    .tuple(fc.option(fc.nat(), { freq: 8 }), statedArb, valuesArb)
    .map(
      ([target, stated, [choices, unknownKey]]) =>
        new UpdateRecord(target, stated, choices, unknownKey),
    ),
);

const batchArb = <T>(step: fc.Arbitrary<T>) => fc.array(step, { minLength: 1, maxLength: 3 });

const expectsRevisionArb = fc.boolean();

const recordOperationsArb = fc
  .tuple(targetArb, recordStepArb, expectsRevisionArb)
  .map(([target, step, expects]) => new RecordOperations(target, [step], oneByOne, expects));

const recordBatchArb = fc
  .tuple(targetArb, batchArb(recordStepArb), expectsRevisionArb)
  .map(([target, steps, expects]) => new RecordOperations(target, steps, asBatch, expects));

const schemaOperationArb = fc
  .tuple(schemaStepArb, expectsRevisionArb)
  .map(([step, expects]) => new SchemaOperations([step], oneByOne, expects));

const undoArb = (max: number) =>
  fc
    .tuple(fc.option(fc.nat({ max }), { freq: 10 }), expectsRevisionArb)
    .map(([target, expects]) => new Undo(target, false, expects));

const tickArb = fc
  .oneof(
    fc.constant(0),
    fc.integer({ min: 1, max: 1_000 }),
    fc.integer({ min: -1_000, max: -1 }),
    fc.integer({ min: -10_000_000_000, max: 10_000_000_000 }),
  )
  .map((by) => new Tick(by));

const queryChoicesArb = fc.record({
  conditions: fc.array(fc.record({ field: fc.nat(), op: fc.nat(), value: fc.nat() }), {
    maxLength: 2,
  }),
  sort: fc.array(fc.record({ field: fc.nat(), desc: fc.boolean() }), { maxLength: 2 }),
  page: fc.oneof(
    { arbitrary: fc.constant({ index: 0, size: 500 }), weight: 3 },
    fc.record({ index: fc.nat({ max: 2 }), size: fc.integer({ min: 1, max: 3 }) }),
  ),
});

const queryArb = fc
  .tuple(targetArb, fc.array(queryChoicesArb, { minLength: 1, maxLength: 3 }), expectsRevisionArb)
  .map(([target, queries, expects]) => new QueryRecords(target, queries, expects));

const commands = [
  queryArb,
  queryArb,
  schemaOperationArb,
  schemaOperationArb,
  fc
    .tuple(batchArb(schemaStepArb), expectsRevisionArb)
    .map(([steps, expects]) => new SchemaOperations(steps, asBatch, expects)),
  recordOperationsArb,
  recordOperationsArb,
  recordBatchArb,
  fc.constant(new Reopen()),
  ...Array.from({ length: 3 }, () => undoArb(4)),
  expectsRevisionArb.map((expects) => new Undo(null, true, expects)),
  fc.constant(new Undo(null, true)),
  fc.nat({ max: 4 }).map((keepLast) => new Prune(keepLast)),
  tickArb,
  tickArb,
];

const schemaStepCommand = (step: fc.Arbitrary<Step<Model>>) =>
  step.map((step) => new SchemaOperations([step], oneByOne));

const linkCommands = [
  queryArb,
  queryArb,
  ...Array.from({ length: 3 }, () => recordOperationsArb),
  recordBatchArb,
  schemaOperationArb,
  schemaOperationArb,
  schemaStepCommand(targetArb.map((target) => new DeleteField(target))),
  schemaStepCommand(targetArb.map((target) => new DeleteTable(target))),
  ...Array.from({ length: 4 }, () => undoArb(8)),
  fc.constant(new Undo(null, true)),
  fc.nat({ max: 8 }).map((keepLast) => new Prune(keepLast)),
  fc.constant(new Reopen()),
  tickArb,
];

const seedRecord = new RecordOperations(
  0,
  [
    new CreateRecord(
      [0, 1, 2].map((field) => ({ field, valid: true, candidate: field + 1 })),
      false,
    ),
  ],
  oneByOne,
);

const seedLinks = new RecordOperations(
  1,
  [
    new CreateRecord(
      [
        { field: 0, valid: true, candidate: 3 },
        { field: 1, valid: true, candidate: 1 },
      ],
      false,
    ),
  ],
  oneByOne,
);

const starts = {
  "an empty Document": [],
  "a Table with Records": [
    new SchemaOperations(
      [
        new CreateTable({ value: "a", valid: true }, { value: "A", valid: true }, [
          { name: "a", label: "A", fieldType: "text" },
          { name: "b", label: "B", fieldType: "number" },
          { name: "c", label: "C", fieldType: "date" },
        ]),
      ],
      oneByOne,
    ),
    seedRecord,
    seedRecord,
  ],
  "Tables with Links": [
    new SchemaOperations(
      [
        new CreateTable({ value: "a", valid: true }, { value: "A", valid: true }, [
          { name: "a", label: "A", fieldType: "text" },
        ]),
      ],
      oneByOne,
    ),
    new SchemaOperations(
      [new AddField(0, { value: "b", valid: true }, { value: "B", valid: true }, "link", 0)],
      oneByOne,
    ),
    new SchemaOperations(
      [
        new CreateTable({ value: "b", valid: true }, { value: "B", valid: true }, [
          { name: "a", label: "A", fieldType: "link", target: 0 },
          { name: "b", label: "B", fieldType: "number" },
        ]),
      ],
      oneByOne,
    ),
    seedRecord,
    seedRecord,
    seedLinks,
    seedLinks,
  ],
} satisfies Record<string, Command[]>;

const validName = (value: string): Tagged => ({ value, valid: true });
const schemaStep = (step: Step<Model>) => new SchemaOperations([step], oneByOne);
const recordStep = (table: number, step: Step<Scope>) =>
  new RecordOperations(table, [step], oneByOne);
const chosen = (field: number, candidate: number): ValueChoice => ({
  field,
  valid: true,
  candidate,
});

const linkStarts = {
  "Tables with Links": starts["Tables with Links"],
  "a Link write one undo away from a Record undone since": [
    ...starts["Tables with Links"],
    recordStep(0, new CreateRecord([], false)),
    recordStep(1, new UpdateRecord(0, "current", [chosen(0, 4)], false)),
    recordStep(1, new UpdateRecord(0, "current", [chosen(0, 1)], false)),
    new Undo(2, false),
  ],
  "a deleted Table holding Links to a Record undone since": [
    ...starts["Tables with Links"],
    schemaStep(new DeleteTable(1)),
    new Undo(3, false),
  ],
  "a deleted Link Field to a Record undone since": [
    ...starts["Tables with Links"],
    schemaStep(new DeleteField(2)),
    new Undo(3, false),
  ],
  "a deleted Link Field whose Links came back to a Record undone before": [
    ...starts["Tables with Links"],
    new Undo(0, false),
    new Undo(2, false),
    new Undo(4, false),
    schemaStep(new DeleteField(2)),
    new Undo(3, false),
    new Undo(1, false),
  ],
  "an undo writing a Link to a Record gone before, into a Link Field made live since": [
    ...starts["Tables with Links"],
    new Undo(0, false),
    new Undo(2, false),
    new Undo(4, false),
    schemaStep(new DeleteField(2)),
    new Undo(3, false),
    new Undo(1, false),
    new Undo(0, false),
    recordStep(0, new CreateRecord([], false)),
    schemaStep(new DeleteField(0)),
    new Undo(null, true),
    new Undo(5, false),
    new Undo(4, false),
  ],
  "a deleted Link Field whose target Table is deleted since": [
    ...starts["Tables with Links"],
    schemaStep(new DeleteField(2)),
    schemaStep(new DeleteTable(0)),
  ],
  "a Link Field into a Table created since": [
    ...starts["Tables with Links"],
    schemaStep(new CreateTable(validName("c"), validName("C"), [])),
    schemaStep(new AddField(1, validName("c"), validName("C"), "link", 2)),
  ],
} satisfies Record<string, Command[]>;

const startReading = Date.parse("2026-03-01T00:00:00.000Z");

const deep = process.env["TABLECORE_DEEP_TESTS"] === "1";

const runs = deep ? { start: 100, linkStart: 50 } : { start: 25, linkStart: 10 };

const modelRun = (start: Command[], arbs: fc.Arbitrary<Command>[], numRuns: number) =>
  fc.assert(
    fc.asyncProperty(fc.commands(arbs, { maxCommands: 30, size: "medium" }), (commands) =>
      withTempFile(async (path) => {
        const clock = { reading: startReading };
        const real: Real = {
          path,
          clock,
          doc: await openDocument(path, { clock: () => clock.reading }),
          handles: new Map(),
          known: new Set(),
          before: new Map(),
          current: { schema: { revision: revision.parse(0), tables: [] }, records: {} },
        };
        const model: Model = {
          tables: [],
          deletedTables: [],
          journal: [],
          nextSeq: 1,
          revision: 0,
          clock: startReading,
          lastAt: Number.NEGATIVE_INFINITY,
          pruned: { seqs: [], tableIds: [], fieldIds: [] },
        };
        try {
          await fc.asyncModelRun(() => ({ model, real }), [...start, ...commands]);
        } finally {
          await real.doc.close();
        }
      }),
    ),
    { numRuns },
  );

const invariantsHold =
  "after every command, schema() equals the model, every invariant holds and every known Record conforms";

describe("schema and Record Operations, undo and prune against a model", () => {
  test.each(Object.entries(starts))(
    `from %s: ${invariantsHold}`,
    (_, start) => modelRun(start, commands, runs.start),
    30_000,
  );

  test.each(Object.entries(linkStarts))(
    `from %s, mostly Link writes, deletes and undo: ${invariantsHold}`,
    (_, start) => modelRun(start, linkCommands, runs.linkStart),
    30_000,
  );
});
