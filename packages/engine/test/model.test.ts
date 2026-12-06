import { describe, expect, test } from "bun:test";

import { type Document, openDocument, type Table, UnknownIdError } from "@tablecore/engine";
import {
  addFieldResult,
  createRecordResult,
  createTableResult,
  type FieldId,
  fieldId,
  type FieldType,
  fieldType,
  type RecordId,
  recordId,
  recordSchemaOf,
  type TableId,
  tableId,
} from "@tablecore/schema";
import fc from "fast-check";
import { z, ZodError } from "zod";

import { untyped, withTempFile } from "./support.ts";

type Value = string | number | boolean;
type FieldModel = { id: FieldId; name: string; label: string; fieldType: FieldType };
type RecordModel = { id: RecordId; values: Map<FieldId, Value | null> };
type TableModel = {
  id: TableId;
  name: string;
  label: string;
  fields: FieldModel[];
  records: RecordModel[];
};
type Model = { tables: TableModel[]; deleted: { tableIds: TableId[]; fieldIds: FieldId[] } };
type Real = { doc: Document; readonly path: string; readonly handles: Map<TableId, Table> };

type Rejection = { by: "zod"; paths: PropertyKey[][] } | { by: "unknownId" };
type Placeholder = (placeholderId: () => number) => unknown;
type Outcome =
  Rejection | { by: "none"; placeholder: Placeholder; commit: (result: unknown) => void };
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
const accepted = (
  commit: (result: unknown) => void,
  placeholder: Placeholder = () => ({}),
): Outcome => ({ by: "none", placeholder, commit });

const invalidPaths = (tags: Record<string, Tagged>) =>
  Object.entries(tags).flatMap(([key, { valid }]) => (valid ? [] : [[key]]));

const sortedPaths = (paths: PropertyKey[][]) => paths.map((path) => JSON.stringify(path)).sort();

const rejectionOf = (attempt: () => unknown) => {
  try {
    attempt();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
};

const expectRejection = (error: unknown, rejection: Rejection, prefix: PropertyKey[] = []) => {
  if (rejection.by === "unknownId") {
    expect(error).toBeInstanceOf(UnknownIdError);
    expect(error instanceof UnknownIdError && error.path).toEqual(prefix);
    return;
  }
  expect(error).toBeInstanceOf(ZodError);
  if (!(error instanceof ZodError)) return;
  expect([...new Set(sortedPaths(error.issues.map(({ path }) => path)))]).toEqual(
    sortedPaths(rejection.paths.map((path) => [...prefix, ...path])),
  );
};

const batchOf = (operations: unknown[]) => ({ type: "batch", operations });

const resultOf = (applied: unknown) => z.object({ result: z.unknown() }).parse(applied).result;

const applyOne = (target: Target, { op, outcome }: Plan) => {
  if (outcome.by === "none") return outcome.commit(resultOf(target.apply(op)));
  expectRejection(
    rejectionOf(() => target.apply(op)),
    outcome,
  );
};

const applyBatch = <M>(target: Target, model: M, steps: Step<M>[]) => {
  const targets = structuredClone(model);
  const predicted = structuredClone(model);
  const plans: Plan[] = [];
  let failed = -1;
  let nextPlaceholderId = 1_000_000;
  const placeholderId = () => nextPlaceholderId++;
  for (const step of steps) {
    const plan = step.plan(predicted, targets);
    if (failed === -1 && plan.outcome.by === "none") {
      plan.outcome.commit(plan.outcome.placeholder(placeholderId));
    } else if (failed === -1) failed = plans.length;
    plans.push(plan);
  }
  const op = batchOf(plans.map(({ op }) => op));
  const failure = plans[failed]?.outcome;
  if (failure !== undefined && failure.by !== "none") {
    return expectRejection(
      rejectionOf(() => target.apply(op)),
      failure,
      ["operations", failed],
    );
  }
  const results = z.array(z.unknown()).parse(resultOf(target.apply(op)));
  steps.forEach((step, index) => {
    const plan = step.plan(model, targets);
    expect(plan.op).toEqual(plans[index]?.op);
    if (plan.outcome.by === "none") plan.outcome.commit(results[index]);
  });
};

const unknownTableId = (model: Model) => model.deleted.tableIds.at(-1) ?? tableId.parse(unknownId);

const unknownFieldId = (model: Model) => model.deleted.fieldIds.at(-1) ?? fieldId.parse(unknownId);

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
            records: [],
          });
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
        table.name = rename.name ?? table.name;
        table.label = rename.label ?? table.label;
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
        field.name = rename.name ?? field.name;
        field.label = rename.label ?? field.label;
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
        model.deleted.tableIds.push(table.id);
        model.deleted.fieldIds.push(...table.fields.map(({ id }) => id));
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
        model.deleted.fieldIds.push(field.id);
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
    rejection: paths.length > 0 ? zod(...paths) : undefined,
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
        (applied) => {
          const record: RecordModel = {
            id: createRecordResult.parse(applied).recordId,
            values: new Map(table.fields.map(({ id }) => [id, null])),
          };
          write(record);
          table.records.push(record);
        },
        (placeholderId) => ({ recordId: placeholderId() }),
      ),
    };
  }

  toString() {
    return `createRecord(${JSON.stringify([this.choices, this.unknownKey])})`;
  }
}

class UpdateRecord implements Step<TableModel> {
  constructor(
    readonly target: number | null,
    readonly choices: ValueChoice[],
    readonly unknownKey: boolean,
  ) {}

  plan(table: TableModel, targets: TableModel): Plan {
    const id = pick(targets.records, this.target)?.id ?? recordId.parse(unknownId);
    const { values, rejection, write } = valuesOf(table, this.choices, this.unknownKey);
    const op = { type: "updateRecord", recordId: id, values };
    if (rejection !== undefined) return { op, outcome: rejection };
    const record = table.records.find((record) => record.id === id);
    if (record === undefined) return { op, outcome: unknown };
    return { op, outcome: accepted(() => write(record)) };
  }

  toString() {
    return `updateRecord(${JSON.stringify([this.target, this.choices, this.unknownKey])})`;
  }
}

type Mode = {
  name: "apply" | "batch";
  run<M>(target: Target, model: M, steps: Step<M>[]): void;
  requests(ops: unknown[]): unknown[];
};

const oneByOne: Mode = {
  name: "apply",
  run: (target, model, steps) => {
    for (const step of steps) applyOne(target, step.plan(model, model));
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
      const read = handle.read(record.id);
      expect(read).toEqual({
        id: record.id,
        ...Object.fromEntries(
          table.fields.map((field) => [field.name, storedValueOf(record, field)]),
        ),
      });
      expect(engine.parse(read)).toEqual(read);
      expect(client.parse(read)).toEqual(read);
    }
  }
};

abstract class Command implements fc.Command<Model, Real> {
  check = () => true;

  run(model: Model, real: Real) {
    this.act(model, real);
    expectConformance(model, real);
  }

  protected abstract act(model: Model, real: Real): void;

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
    this.mode.run(untyped(real.doc), model, this.steps);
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
      return this.mode.run(untyped(handleOf(real, table.id)), table, this.steps);
    }
    const stale = [...real.handles].find(([id]) => !model.tables.some((table) => table.id === id));
    if (stale === undefined) {
      expect(() => real.doc.table(unknownTableId(model))).toThrow(UnknownIdError);
      return;
    }
    const [id, handle] = stale;
    const deleted: TableModel = { id, name: "", label: "", fields: [], records: [] };
    const ops = this.steps.map((step) => step.plan(deleted, deleted).op);
    for (const op of this.mode.requests(ops)) {
      expectRejection(
        rejectionOf(() => untyped(handle).apply(op)),
        unknown,
      );
    }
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
  }

  toString() {
    return "reopen";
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

const recordStepArb: fc.Arbitrary<Step<TableModel>> = fc.oneof(
  valuesArb.map(([choices, unknownKey]) => new CreateRecord(choices, unknownKey)),
  fc
    .tuple(fc.option(fc.nat(), { freq: 8 }), valuesArb)
    .map(([target, [choices, unknownKey]]) => new UpdateRecord(target, choices, unknownKey)),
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
];

describe("schema and Record Operations against a model", () => {
  test("after every command, schema() equals the model, every invariant holds and every known Record conforms", () => {
    fc.assert(
      fc.property(fc.commands(commands, { maxCommands: 30, size: "medium" }), (commands) =>
        withTempFile((path) => {
          const real: Real = { path, doc: openDocument(path), handles: new Map() };
          try {
            fc.modelRun(
              () => ({ model: { tables: [], deleted: { tableIds: [], fieldIds: [] } }, real }),
              commands,
            );
          } finally {
            real.doc.close();
          }
        }),
      ),
    );
  });
});
