import { describe, expect, test } from "bun:test";

import {
  ConflictError,
  type Document,
  openDocument,
  type Table,
  UnknownIdError,
} from "@tablecore/engine";
import {
  addFieldResult,
  createRecordResult,
  createTableResult,
  type FieldId,
  fieldId,
  type FieldType,
  fieldType,
  name,
  type RecordId,
  recordId,
  recordSchemaOf,
  type TableId,
  tableId,
  type Touch,
  updateRecordResult,
} from "@tablecore/schema";
import fc from "fast-check";
import { z, ZodError } from "zod";

import { rejectionOf, untyped, withTempFile } from "./support.ts";

type Value = string | number | boolean;
type Values = [FieldId, Value | null][];
type FieldModel = { id: FieldId; name: string; label: string; fieldType: FieldType };
type Deleted<T> = T & { deletedSeq: number };
type RecordModel = { id: RecordId; version: number; values: Map<FieldId, Value | null> };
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
  | { do: "writeValues"; tableId: TableId; recordId: RecordId; version: number; values: Values }
  | { do: "deleteRecord"; tableId: TableId; recordId: RecordId }
  | { do: "insertRecord"; tableId: TableId; recordId: RecordId; version: number; values: Values };
type Effect = { inverse: Inverse; touches: Touch[] };
type Entry = { seq: number; undoes?: number; inverse: Inverse[]; touches: Touch[] };
type Model = {
  tables: TableModel[];
  deletedTables: Deleted<TableModel>[];
  journal: Entry[];
  nextSeq: number;
  pruned: { seqs: number[]; tableIds: TableId[]; fieldIds: FieldId[] };
};
type Snapshot = { schema: unknown; records: Record<string, unknown> };
type Real = {
  doc: Document;
  readonly path: string;
  readonly handles: Map<TableId, Table>;
  readonly known: Set<string>;
  readonly before: Map<number, Snapshot>;
  current: Snapshot;
};

type Rejection =
  | { by: "zod"; paths: PropertyKey[][] }
  | { by: "unknownId"; kind?: "seq" }
  | { by: "conflict"; reason: "undo" | "version"; seq: number; touched: Touch[] };
type Placeholder = (placeholderId: () => number, seq: number) => unknown;
type Commit = (result: unknown, seq: number) => Effect;
type Outcome = Rejection | { by: "none"; placeholder: Placeholder; commit: Commit };
type Plan = { op: unknown; outcome: Outcome };
type Step<M> = { plan(model: M, targets: M): Plan; toString(): string };
type Target = { apply(op: unknown): unknown };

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
const fieldTypeArb = fc.constantFrom(...fieldType.options);
const targetArb = fc.option(fc.nat(), { freq: 6 });
const renamedArb = <T>(arb: fc.Arbitrary<T>) => fc.option(arb, { freq: 2 });
const mostly = (likely: boolean) =>
  fc.oneof(
    { arbitrary: fc.constant(likely), weight: 9 },
    { arbitrary: fc.constant(!likely), weight: 1 },
  );

const unknownId = 999_999;

const zod = (...paths: PropertyKey[][]): Rejection => ({ by: "zod", paths });
const unknown: Rejection = { by: "unknownId" };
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
    expect({
      reason: error.reason,
      seq: error.seq,
      touched: sortedTouches(error.touched),
      path: error.path,
    }).toEqual<unknown>({
      reason: rejection.reason,
      seq: rejection.seq,
      touched: sortedTouches(rejection.touched),
      path: prefix,
    });
    return;
  }
  if (rejection.by === "unknownId") {
    expect(error).toBeInstanceOf(UnknownIdError);
    expect(error instanceof UnknownIdError && error.path).toEqual(prefix);
    if (rejection.kind !== undefined) expect(error).toHaveProperty("kind", rejection.kind);
    return;
  }
  expect(error).toBeInstanceOf(ZodError);
  if (!(error instanceof ZodError)) return;
  expect([...new Set(sortedPaths(error.issues.map(({ path }) => path)))]).toEqual(
    sortedPaths(rejection.paths.map((path) => [...prefix, ...path])),
  );
};

const batchOf = (operations: unknown[]) => ({ type: "batch", operations });

const appliedOf = (applied: unknown) =>
  z.object({ seq: z.number(), result: z.unknown() }).parse(applied);

type Applied = { seq: number; effects: Effect[]; undoes?: number } | undefined;

const applyOne = (target: Target, { op, outcome }: Plan, nextSeq: number): Applied => {
  if (outcome.by === "none") {
    const { seq, result } = appliedOf(target.apply(op));
    return { seq, effects: [outcome.commit(result, nextSeq)] };
  }
  expectRejection(
    rejectionOf(() => target.apply(op)),
    outcome,
  );
  return undefined;
};

const applyBatch = <M>(target: Target, model: M, steps: Step<M>[], nextSeq: number): Applied => {
  const targets = structuredClone(model);
  const predicted = structuredClone(model);
  const plans: Plan[] = [];
  let failed = -1;
  let nextPlaceholderId = 1_000_000;
  const placeholderId = () => nextPlaceholderId++;
  for (const step of steps) {
    const plan = step.plan(predicted, targets);
    if (failed === -1 && plan.outcome.by === "none") {
      plan.outcome.commit(plan.outcome.placeholder(placeholderId, nextSeq), nextSeq);
    } else if (failed === -1) failed = plans.length;
    plans.push(plan);
  }
  const op = batchOf(plans.map(({ op }) => op));
  const failure = plans[failed]?.outcome;
  if (failure !== undefined && failure.by !== "none") {
    expectRejection(
      rejectionOf(() => target.apply(op)),
      failure,
      ["operations", failed],
    );
    return undefined;
  }
  const applied = appliedOf(target.apply(op));
  const results = z.array(z.unknown()).parse(applied.result);
  const effects = steps.flatMap((step, index) => {
    const plan = step.plan(model, targets);
    expect(plan.op).toEqual(plans[index]?.op);
    return plan.outcome.by === "none" ? [plan.outcome.commit(results[index], nextSeq)] : [];
  });
  return { seq: applied.seq, effects };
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
  record: (tableId: TableId, recordId: RecordId): Touch[] => [
    { kind: "record", tableId, recordId },
  ],
  values: (tableId: TableId, recordId: RecordId, values: Values): Touch[] =>
    values.map(([fieldId]) => ({ kind: "value", tableId, recordId, fieldId })),
};

const pick = <T>(items: T[], target: number | null) =>
  target === null ? undefined : items[target % Math.max(items.length, 1)];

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
    readonly fields: { name: string; label: string; fieldType: FieldType }[],
  ) {}

  plan(model: Model): Plan {
    const op = { type: "createTable", name: this.name.value, label: this.label.value };
    const planOf = (outcome: Outcome) => ({ op: { ...op, fields: this.fields }, outcome });
    const invalid = invalidPaths({ name: this.name, label: this.label });
    if (invalid.length > 0) return planOf(zod(...invalid));
    if (model.tables.some(({ name }) => name === op.name)) return planOf(zod(["name"]));
    return planOf(
      accepted(
        (applied) => {
          const result = createTableResult.parse(applied);
          model.tables.push({
            id: result.tableId,
            name: op.name,
            label: op.label,
            fields: this.fields.map((field, i) => {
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
  ) {}

  plan(model: Model, targets: Model): Plan {
    const { id, table } = lookupTable(model, targets, this.target);
    const op = {
      type: "addField",
      tableId: id,
      name: this.name.value,
      label: this.label.value,
      fieldType: this.fieldType,
    };
    const invalid = invalidPaths({ name: this.name, label: this.label });
    if (invalid.length > 0) return { op, outcome: zod(...invalid) };
    if (table === undefined) return { op, outcome: unknown };
    if (table.fields.some(({ name }) => name === op.name)) return { op, outcome: zod(["name"]) };
    return {
      op,
      outcome: accepted(
        (applied) => {
          const { fieldId } = addFieldResult.parse(applied);
          table.fields.push({
            id: fieldId,
            name: op.name,
            label: op.label,
            fieldType: op.fieldType,
          });
          for (const record of table.records) record.values.set(fieldId, null);
          return {
            inverse: { do: "deleteField", tableId: table.id, fieldId },
            touches: touches.field(table.id, fieldId, op.name),
          };
        },
        (placeholderId) => ({ fieldId: placeholderId() }),
      ),
    };
  }

  toString() {
    return `addField(${JSON.stringify([this.target, this.name, this.label, this.fieldType])})`;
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
    if (model.tables.some((other) => other !== table && other.name === rename.name)) {
      return { op, outcome: zod(["name"]) };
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
    if (table.fields.some((other) => other !== field && other.name === rename.name)) {
      return { op, outcome: zod(["name"]) };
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
  { accepted: true; stored: Value | null } | { accepted: false }
);

const valid = (input: Value | null, stored: Value | null = input): ValueCandidate => ({
  input,
  accepted: true,
  stored,
});
const invalid = (input: unknown): ValueCandidate => ({ input, accepted: false });

const valueCandidates: Record<FieldType, { valid: ValueCandidate[]; invalid: ValueCandidate[] }> = {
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
};

type ValueChoice = { field: number; valid: boolean; candidate: number };
type Stated = "current" | "missing" | -2 | -1 | 1 | 2;

const unknownNameOf = (table: TableModel) =>
  ["a", "b", "c"].find((name) => !table.fields.some((field) => field.name === name)) ?? "id";

const valuesOf = (table: TableModel, choices: ValueChoice[], unknownKey: boolean) => {
  const written = new Map<string, { field: FieldModel; candidate: ValueCandidate }>();
  for (const choice of choices) {
    const field = pick(table.fields, choice.field);
    if (field === undefined) continue;
    const { valid, invalid } = valueCandidates[field.fieldType];
    const candidate = pick(choice.valid ? valid : invalid, choice.candidate);
    if (candidate !== undefined) written.set(field.name, { field, candidate });
  }
  const entries = [...written.values()];
  const extra = unknownKey ? { [unknownNameOf(table)]: 1 } : {};
  const paths = [
    ...entries.flatMap(({ field, candidate }) =>
      candidate.accepted ? [] : [["values", field.name]],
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
    written: entries.map(({ field }) => field.id).toSorted((a, b) => a - b),
    write: (record: RecordModel) => {
      for (const { field, candidate } of entries) {
        if (candidate.accepted) record.values.set(field.id, candidate.stored);
      }
    },
  };
};

class CreateRecord implements Step<TableModel> {
  constructor(
    readonly choices: ValueChoice[],
    readonly unknownKey: boolean,
  ) {}

  plan(table: TableModel): Plan {
    const { values, rejection, write } = valuesOf(table, this.choices, this.unknownKey);
    const op = { type: "createRecord", values };
    if (rejection !== undefined) return { op, outcome: rejection };
    return {
      op,
      outcome: accepted(
        (applied, seq) => {
          const { recordId, version } = createRecordResult.parse(applied);
          expect<number>(version).toBe(seq);
          const record: RecordModel = {
            id: recordId,
            version: seq,
            values: new Map(table.fields.map(({ id }) => [id, null])),
          };
          write(record);
          table.records.push(record);
          return {
            inverse: { do: "deleteRecord", tableId: table.id, recordId: record.id },
            touches: touches.record(table.id, record.id),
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

class UpdateRecord implements Step<TableModel> {
  constructor(
    readonly target: number | null,
    readonly stated: Stated,
    readonly choices: ValueChoice[],
    readonly unknownKey: boolean,
  ) {}

  plan(table: TableModel, targets: TableModel): Plan {
    const before = pick(targets.records, this.target);
    const id = before?.id ?? recordId.parse(unknownId);
    const expectedVersion = statedVersion(this.stated, before?.version ?? 1);
    const { values, invalid, rejection, written, write } = valuesOf(
      table,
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
      const touched = touches.record(table.id, id);
      return { op, outcome: { by: "conflict", reason: "version", seq: before.version, touched } };
    }
    return {
      op,
      outcome: accepted(
        (applied, seq) => {
          expect(updateRecordResult.parse(applied)).toEqual<unknown>({ version: seq });
          const old: Values = written.map((fieldId) => [
            fieldId,
            record.values.get(fieldId) ?? null,
          ]);
          const version = record.version;
          write(record);
          record.version = seq;
          return {
            inverse: { do: "writeValues", tableId: table.id, recordId: id, version, values: old },
            touches: touches.values(table.id, id, old),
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

type Mode = {
  name: "apply" | "batch";
  run<M>(target: Target, model: M, steps: Step<M>[], nextSeq: number): Applied;
  requests(ops: unknown[]): unknown[];
};

const oneByOne: Mode = {
  name: "apply",
  run: (target, model, [step], nextSeq) => {
    if (step === undefined) throw new Error("one by one applies exactly one Operation");
    return applyOne(target, step.plan(model, model), nextSeq);
  },
  requests: (ops) => ops,
};

const asBatch: Mode = { name: "batch", run: applyBatch, requests: (ops) => [batchOf(ops)] };

const handleOf = (real: Real, id: TableId) => {
  const known = real.handles.get(id);
  if (known !== undefined) return known;
  const handle = real.doc.table(id);
  real.handles.set(id, handle);
  return handle;
};

const storedValueOf = (record: RecordModel, field: FieldModel) => {
  const value = record.values.get(field.id);
  if (value === undefined) throw new Error("the model holds a Value or no Value for every Field");
  return value;
};

const conflict = (
  seq: number,
  touched: Touch[],
  reason: "undo" | "version" = "undo",
): Rejection => ({ by: "conflict", reason, seq, touched });

const metadataOf = ({ id, name, label, fields }: TableModel) => ({ id, name, label, fields });

const expectConformance = (model: Model, real: Real) => {
  const schema = real.doc.schema();
  expect(schema).toEqual<unknown>({ tables: model.tables.map(metadataOf) });
  expect(real.doc.checkInvariants()).toEqual([]);
  for (const table of model.tables) {
    const handle = handleOf(real, table.id);
    const engine = handle.recordSchema();
    const client = recordSchemaOf(schema.tables.find(({ id }) => id === table.id)?.fields ?? []);
    for (const record of table.records) {
      const stale = { type: "updateRecord", recordId: record.id, values: {} };
      for (const expectedVersion of [record.version + 1, record.version > 1 ? 1 : 2]) {
        expectRejection(
          rejectionOf(() => untyped(handle).apply({ ...stale, expectedVersion })),
          conflict(record.version, touches.record(table.id, record.id), "version"),
        );
      }
      const read = handle.read(record.id);
      expect(read).toEqual<unknown>({
        id: record.id,
        version: record.version,
        ...Object.fromEntries(
          table.fields.map((field) => [field.name, storedValueOf(record, field)]),
        ),
      });
      expect(engine.parse(read)).toEqual(read);
      expect(client.parse(read)).toEqual(read);
    }
  }
};

const readKnown = (doc: Document, key: string) => {
  const [table, record] = key.split(":").map(Number);
  try {
    return doc.table(tableId.parse(table)).read(recordId.parse(record));
  } catch (error) {
    if (error instanceof UnknownIdError) return "unknown";
    throw error;
  }
};

const snapshotOf = (real: Real): Snapshot => ({
  schema: real.doc.schema(),
  records: Object.fromEntries([...real.known].map((key) => [key, readKnown(real.doc, key)])),
});

const uniqueTouches = (all: Touch[]) =>
  all.filter((touch, index) => all.findIndex((t) => touchKey(t) === touchKey(touch)) === index);

const journal = (model: Model, applied: Applied) => {
  if (applied === undefined) return;
  expect(applied.seq).toBe(model.nextSeq);
  model.journal.push({
    seq: applied.seq,
    ...(applied.undoes === undefined ? {} : { undoes: applied.undoes }),
    inverse: applied.effects.map(({ inverse }) => inverse).toReversed(),
    touches: uniqueTouches(applied.effects.flatMap(({ touches }) => touches)),
  });
  model.nextSeq += 1;
};

abstract class Command implements fc.Command<Model, Real> {
  check(_: Readonly<Model>) {
    return true;
  }

  run(model: Model, real: Real) {
    const applied = this.act(model, real);
    journal(model, applied);
    if (applied !== undefined) real.before.set(applied.seq, real.current);
    expectConformance(model, real);
    for (const table of [...model.tables, ...model.deletedTables]) {
      for (const record of table.records) real.known.add(`${table.id}:${record.id}`);
    }
    real.current = snapshotOf(real);
  }

  protected abstract act(model: Model, real: Real): Applied;

  abstract toString(): string;
}

class SchemaOperations extends Command {
  constructor(
    readonly steps: Step<Model>[],
    readonly mode: Mode,
  ) {
    super();
  }

  protected act(model: Model, real: Real) {
    return this.mode.run(untyped(real.doc), model, this.steps, model.nextSeq);
  }

  toString() {
    return `${this.mode.name}(${this.steps.join(", ")})`;
  }
}

class RecordOperations extends Command {
  constructor(
    readonly target: number | null,
    readonly steps: Step<TableModel>[],
    readonly mode: Mode,
  ) {
    super();
  }

  protected act(model: Model, real: Real) {
    const table = pick(model.tables, this.target);
    if (table !== undefined) {
      return this.mode.run(untyped(handleOf(real, table.id)), table, this.steps, model.nextSeq);
    }
    const stale = [...real.handles].find(([id]) => !model.tables.some((table) => table.id === id));
    if (stale === undefined) {
      expect(() => real.doc.table(unknownTableId(model))).toThrow(UnknownIdError);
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
    const ops = this.steps.map((step) => step.plan(deleted, deleted).op);
    for (const op of this.mode.requests(ops)) {
      expectRejection(
        rejectionOf(() => untyped(handle).apply(op)),
        unknown,
      );
    }
    return undefined;
  }

  toString() {
    return `table(${JSON.stringify(this.target)}).${this.mode.name}(${this.steps.join(", ")})`;
  }
}

class Reopen extends Command {
  protected act(_: Model, real: Real) {
    real.doc.close();
    real.doc = openDocument(real.path);
    real.handles.clear();
    return undefined;
  }

  toString() {
    return "reopen";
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
      return touches.values(inverse.tableId, inverse.recordId, inverse.values);
    case "deleteRecord":
    case "insertRecord":
      return touches.record(inverse.tableId, inverse.recordId);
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

const recordOf = (touch: Touch) =>
  touch.kind === "record" || touch.kind === "value"
    ? `${touch.tableId}:${touch.recordId}`
    : undefined;

const overlap = (need: Touch, touch: Touch) => {
  const kinds = new Set([need.kind, touch.kind]);
  if (kinds.has("record") && kinds.has("value")) return recordOf(need) === recordOf(touch);
  return touchKey(need) === touchKey(touch);
};

const inside = (container: Touch, touch: Touch) => {
  if (container.kind === "table") return "tableId" in touch && touch.tableId === container.tableId;
  if (container.kind === "field") {
    return (
      touch.kind === "value" &&
      touch.tableId === container.tableId &&
      touch.fieldId === container.fieldId
    );
  }
  return false;
};

const blockedBy = (touch: Touch) => (inverse: Inverse) => {
  const removes = inverse.do === "deleteTable" || inverse.do === "deleteField";
  return touchesOfInverse(inverse).some(
    (need) => overlap(need, touch) || (removes && inside(need, touch)),
  );
};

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

const fieldOf = ({ id, name, label, fieldType }: FieldModel): FieldModel => ({
  id,
  name,
  label,
  fieldType,
});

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
        if (!record.values.has(field.id)) record.values.set(field.id, null);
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
      for (const [fieldId, value] of inverse.values) record.values.set(fieldId, value);
      const { version } = record;
      record.version = inverse.version;
      return { ...inverse, version, values: old };
    }
    case "deleteRecord": {
      const table = liveTable(model, inverse.tableId);
      const { version, values } = take(table.records, inverse.recordId);
      return { ...inverse, do: "insertRecord", version, values: [...values] };
    }
    case "insertRecord": {
      const table = liveTable(model, inverse.tableId);
      const values = new Map(inverse.values);
      for (const { id } of [...table.fields, ...table.deletedFields]) {
        if (!values.has(id)) values.set(id, null);
      }
      table.records.push({ id: inverse.recordId, version: inverse.version, values });
      return { do: "deleteRecord", tableId: table.id, recordId: inverse.recordId };
    }
  }
};

const planUndo = (model: Model, target: number): Rejection | { next: Model; effects: Effect[] } => {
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
    effects.push({ inverse: runInverse(next, inverse), touches: touchesOfInverse(inverse) });
  }
  return { next, effects };
};

class Undo extends Command {
  constructor(
    readonly target: number | null,
    readonly latest: boolean,
  ) {
    super();
  }

  override check(model: Readonly<Model>) {
    return this.target === null && !this.latest ? true : model.journal.length > 0;
  }

  protected act(model: Model, real: Real) {
    const entries = model.journal.toReversed();
    const entry = this.latest ? entries[0] : pick(entries, this.target);
    const target = entry?.seq ?? model.pruned.seqs.at(-1) ?? model.nextSeq;
    const op = { type: "undo", seq: target };
    const planned = planUndo(model, target);
    if ("by" in planned) {
      expectRejection(
        rejectionOf(() => untyped(real.doc).apply(op)),
        planned,
      );
      return undefined;
    }
    const applied = appliedOf(untyped(real.doc).apply(op));
    expect(applied.result).toEqual({});
    Object.assign(model, planned.next);
    if (this.latest) this.expectBefore(real, target);
    return { seq: applied.seq, effects: planned.effects, undoes: target };
  }

  private expectBefore(real: Real, target: number) {
    const before = real.before.get(target);
    if (before === undefined) throw new Error(`no snapshot before ${target}`);
    const now = snapshotOf(real);
    expect(now).toEqual({
      schema: before.schema,
      records: {
        ...Object.fromEntries(Object.keys(now.records).map((key) => [key, "unknown"])),
        ...before.records,
      },
    });
  }

  toString() {
    return this.latest ? "undoLatest" : `undo(${JSON.stringify(this.target)})`;
  }
}

class Prune extends Command {
  constructor(readonly keepLast: number) {
    super();
  }

  protected act(model: Model, real: Real) {
    real.doc.prune({ keepLast: this.keepLast });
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

const fieldsArb = fc.uniqueArray(
  fc.record({
    name: fc.constantFrom("a", "b", "c"),
    label: fc.constantFrom("A", "B"),
    fieldType: fieldTypeArb,
  }),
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
      .tuple(targetArb, nameArb, labelArb, fieldTypeArb)
      .map(([target, name, label, type]) => new AddField(target, name, label, type)),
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

const recordStepArb: fc.Arbitrary<Step<TableModel>> = fc.oneof(
  valuesArb.map(([choices, unknownKey]) => new CreateRecord(choices, unknownKey)),
  fc
    .tuple(fc.option(fc.nat(), { freq: 8 }), statedArb, valuesArb)
    .map(
      ([target, stated, [choices, unknownKey]]) =>
        new UpdateRecord(target, stated, choices, unknownKey),
    ),
);

const batchArb = <T>(step: fc.Arbitrary<T>) => fc.array(step, { minLength: 1, maxLength: 3 });

const recordOperationsArb = fc
  .tuple(targetArb, recordStepArb)
  .map(([target, step]) => new RecordOperations(target, [step], oneByOne));

const recordBatchArb = fc
  .tuple(targetArb, batchArb(recordStepArb))
  .map(([target, steps]) => new RecordOperations(target, steps, asBatch));

const commands = [
  schemaStepArb.map((step) => new SchemaOperations([step], oneByOne)),
  schemaStepArb.map((step) => new SchemaOperations([step], oneByOne)),
  batchArb(schemaStepArb).map((steps) => new SchemaOperations(steps, asBatch)),
  recordOperationsArb,
  recordOperationsArb,
  recordBatchArb,
  fc.constant(new Reopen()),
  ...Array.from({ length: 3 }, () =>
    fc.option(fc.nat({ max: 4 }), { freq: 10 }).map((target) => new Undo(target, false)),
  ),
  fc.constant(new Undo(null, true)),
  fc.constant(new Undo(null, true)),
  fc.nat({ max: 4 }).map((keepLast) => new Prune(keepLast)),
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
} satisfies Record<string, Command[]>;

describe("schema and Record Operations, undo and prune against a model", () => {
  test.each(Object.entries(starts))(
    "from %s: after every command, schema() equals the model, every invariant holds and every known Record conforms",
    (_, start) => {
      fc.assert(
        fc.property(fc.commands(commands, { maxCommands: 30, size: "medium" }), (commands) =>
          withTempFile((path) => {
            const real: Real = {
              path,
              doc: openDocument(path),
              handles: new Map(),
              known: new Set(),
              before: new Map(),
              current: { schema: { tables: [] }, records: {} },
            };
            const model: Model = {
              tables: [],
              deletedTables: [],
              journal: [],
              nextSeq: 1,
              pruned: { seqs: [], tableIds: [], fieldIds: [] },
            };
            try {
              fc.modelRun(() => ({ model, real }), [...start, ...commands]);
            } finally {
              real.doc.close();
            }
          }),
        ),
      );
    },
  );
});
