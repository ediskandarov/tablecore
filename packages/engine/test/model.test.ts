import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Document, openDocument, UnknownIdError } from "@tablecore/engine";
import {
  type FieldId,
  fieldId,
  type FieldType,
  fieldType,
  type TableId,
  tableId,
} from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

type FieldModel = { id: FieldId; name: string; label: string; fieldType: FieldType };
type TableModel = { id: TableId; name: string; label: string; fields: FieldModel[] };
type Model = { tables: TableModel[]; deleted: { tableIds: TableId[]; fieldIds: FieldId[] } };
type Real = { doc: Document; readonly path: string };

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

const invalidPaths = (tags: Record<string, Tagged>) =>
  Object.entries(tags).flatMap(([key, { valid }]) => (valid ? [] : [[key]]));

const sortedPaths = (paths: PropertyKey[][]) => paths.map((path) => JSON.stringify(path)).sort();

const expectZodError = (attempt: () => unknown, paths: PropertyKey[][]) => {
  try {
    attempt();
  } catch (error) {
    expect(error).toBeInstanceOf(ZodError);
    if (!(error instanceof ZodError)) return;
    expect([...new Set(sortedPaths(error.issues.map(({ path }) => path)))]).toEqual(
      sortedPaths(paths),
    );
    return;
  }
  throw new Error("expected a ZodError");
};

const resolveTable = (model: Model, target: number | null) =>
  target === null ? undefined : model.tables[target % Math.max(model.tables.length, 1)];

const unknownTableId = (model: Model) =>
  model.deleted.tableIds.at(-1) ??
  tableId.parse(Math.max(0, ...model.tables.map(({ id }) => id)) + 1);

const liveFields = (model: Model) => model.tables.flatMap(({ fields }) => fields);

const resolveField = (model: Model, target: number | null) => {
  const fields = liveFields(model);
  return target === null ? undefined : fields[target % Math.max(fields.length, 1)];
};

const unknownFieldId = (model: Model) =>
  model.deleted.fieldIds.at(-1) ??
  fieldId.parse(Math.max(0, ...liveFields(model).map(({ id }) => id)) + 1);

const renameOf = (name: Tagged | null, label: Tagged | null) => ({
  ...(name === null ? {} : { name: name.value }),
  ...(label === null ? {} : { label: label.value }),
});

const renameTags = (name: Tagged | null, label: Tagged | null) => ({
  ...(name === null ? {} : { name }),
  ...(label === null ? {} : { label }),
});

abstract class SchemaCommand implements fc.Command<Model, Real> {
  check = () => true;

  run(model: Model, real: Real) {
    this.act(model, real);
    expect(real.doc.schema()).toEqual<unknown>({ tables: model.tables });
    expect(real.doc.checkInvariants()).toEqual([]);
  }

  protected abstract act(model: Model, real: Real): void;

  abstract toString(): string;
}

class CreateTable extends SchemaCommand {
  constructor(
    readonly name: Tagged,
    readonly label: Tagged,
    readonly fields: { name: string; label: string; fieldType: FieldType }[],
  ) {
    super();
  }

  protected act(model: Model, real: Real) {
    const op = {
      type: "createTable",
      name: this.name.value,
      label: this.label.value,
      fields: this.fields,
    } as const;
    const invalid = invalidPaths({ name: this.name, label: this.label });
    if (invalid.length > 0) return expectZodError(() => real.doc.apply(op), invalid);
    if (model.tables.some(({ name }) => name === op.name)) {
      return expectZodError(() => real.doc.apply(op), [["name"]]);
    }
    const { result } = real.doc.apply(op);
    model.tables.push({
      id: result.tableId,
      name: op.name,
      label: op.label,
      fields: op.fields.map((field, i) => {
        const id = result.fieldIds[i];
        if (id === undefined) throw new Error("createTable returns one FieldId per Field");
        return { id, ...field };
      }),
    });
  }

  toString() {
    return `createTable(${JSON.stringify([this.name, this.label, this.fields])})`;
  }
}

class AddField extends SchemaCommand {
  constructor(
    readonly target: number | null,
    readonly name: Tagged,
    readonly label: Tagged,
    readonly fieldType: FieldType,
  ) {
    super();
  }

  protected act(model: Model, real: Real) {
    const table = resolveTable(model, this.target);
    const op = {
      type: "addField",
      tableId: table?.id ?? unknownTableId(model),
      name: this.name.value,
      label: this.label.value,
      fieldType: this.fieldType,
    } as const;
    const invalid = invalidPaths({ name: this.name, label: this.label });
    if (invalid.length > 0) return expectZodError(() => real.doc.apply(op), invalid);
    if (table === undefined) {
      expect(() => real.doc.apply(op)).toThrow(UnknownIdError);
      return;
    }
    if (table.fields.some(({ name }) => name === op.name)) {
      return expectZodError(() => real.doc.apply(op), [["name"]]);
    }
    const { result } = real.doc.apply(op);
    table.fields.push({
      id: result.fieldId,
      name: op.name,
      label: op.label,
      fieldType: op.fieldType,
    });
  }

  toString() {
    return `addField(${JSON.stringify([this.target, this.name, this.label, this.fieldType])})`;
  }
}

class RenameTable extends SchemaCommand {
  constructor(
    readonly target: number | null,
    readonly name: Tagged | null,
    readonly label: Tagged | null,
  ) {
    super();
  }

  protected act(model: Model, real: Real) {
    const table = resolveTable(model, this.target);
    const op = {
      type: "renameTable",
      tableId: table?.id ?? unknownTableId(model),
      ...renameOf(this.name, this.label),
    } as const;
    if (this.name === null && this.label === null) {
      return expectZodError(() => real.doc.apply(op), [[]]);
    }
    const invalid = invalidPaths(renameTags(this.name, this.label));
    if (invalid.length > 0) return expectZodError(() => real.doc.apply(op), invalid);
    if (table === undefined) {
      expect(() => real.doc.apply(op)).toThrow(UnknownIdError);
      return;
    }
    if (model.tables.some((other) => other !== table && other.name === op.name)) {
      return expectZodError(() => real.doc.apply(op), [["name"]]);
    }
    real.doc.apply(op);
    table.name = op.name ?? table.name;
    table.label = op.label ?? table.label;
  }

  toString() {
    return `renameTable(${JSON.stringify([this.target, this.name, this.label])})`;
  }
}

class RenameField extends SchemaCommand {
  constructor(
    readonly target: number | null,
    readonly fieldTarget: number,
    readonly name: Tagged | null,
    readonly label: Tagged | null,
  ) {
    super();
  }

  protected act(model: Model, real: Real) {
    const table = resolveTable(model, this.target);
    const field = table?.fields[this.fieldTarget % Math.max(table.fields.length, 1)];
    const op = {
      type: "renameField",
      fieldId: field?.id ?? unknownFieldId(model),
      ...renameOf(this.name, this.label),
    } as const;
    if (this.name === null && this.label === null) {
      return expectZodError(() => real.doc.apply(op), [[]]);
    }
    const invalid = invalidPaths(renameTags(this.name, this.label));
    if (invalid.length > 0) return expectZodError(() => real.doc.apply(op), invalid);
    if (table === undefined || field === undefined) {
      expect(() => real.doc.apply(op)).toThrow(UnknownIdError);
      return;
    }
    if (table.fields.some((other) => other !== field && other.name === op.name)) {
      return expectZodError(() => real.doc.apply(op), [["name"]]);
    }
    real.doc.apply(op);
    field.name = op.name ?? field.name;
    field.label = op.label ?? field.label;
  }

  toString() {
    return `renameField(${JSON.stringify([this.target, this.fieldTarget, this.name, this.label])})`;
  }
}

class DeleteTable extends SchemaCommand {
  constructor(readonly target: number | null) {
    super();
  }

  protected act(model: Model, real: Real) {
    const table = resolveTable(model, this.target);
    const op = { type: "deleteTable", tableId: table?.id ?? unknownTableId(model) } as const;
    if (table === undefined) {
      expect(() => real.doc.apply(op)).toThrow(UnknownIdError);
      return;
    }
    real.doc.apply(op);
    model.tables.splice(model.tables.indexOf(table), 1);
    model.deleted.tableIds.push(table.id);
    model.deleted.fieldIds.push(...table.fields.map(({ id }) => id));
  }

  toString() {
    return `deleteTable(${JSON.stringify(this.target)})`;
  }
}

class DeleteField extends SchemaCommand {
  constructor(readonly target: number | null) {
    super();
  }

  protected act(model: Model, real: Real) {
    const field = resolveField(model, this.target);
    const op = { type: "deleteField", fieldId: field?.id ?? unknownFieldId(model) } as const;
    const table = model.tables.find(({ fields }) => field !== undefined && fields.includes(field));
    if (field === undefined || table === undefined) {
      expect(() => real.doc.apply(op)).toThrow(UnknownIdError);
      return;
    }
    real.doc.apply(op);
    table.fields.splice(table.fields.indexOf(field), 1);
    model.deleted.fieldIds.push(field.id);
  }

  toString() {
    return `deleteField(${JSON.stringify(this.target)})`;
  }
}

class Reopen extends SchemaCommand {
  protected act(_: Model, real: Real) {
    real.doc.close();
    real.doc = openDocument(real.path);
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

const schemaCommands = [
  fc
    .tuple(nameArb, labelArb, fieldsArb)
    .map(([name, label, fields]) => new CreateTable(name, label, fields)),
  fc
    .tuple(targetArb, nameArb, labelArb, fieldTypeArb)
    .map(([target, name, label, type]) => new AddField(target, name, label, type)),
  fc
    .tuple(targetArb, renamedArb(nameArb), renamedArb(labelArb))
    .map(([target, name, label]) => new RenameTable(target, name, label)),
  fc
    .tuple(targetArb, fc.nat(), renamedArb(nameArb), renamedArb(labelArb))
    .map(([target, field, name, label]) => new RenameField(target, field, name, label)),
  targetArb.map((target) => new DeleteTable(target)),
  targetArb.map((target) => new DeleteField(target)),
  fc.constant(new Reopen()),
];

describe("schema Operations against a model", () => {
  test("after every command, schema() equals the model and every invariant holds", () => {
    fc.assert(
      fc.property(fc.commands(schemaCommands, { maxCommands: 30 }), (commands) => {
        const dir = mkdtempSync(join(tmpdir(), "tablecore-"));
        const path = join(dir, "document.sqlite");
        const real: Real = { path, doc: openDocument(path) };
        try {
          fc.modelRun(
            () => ({ model: { tables: [], deleted: { tableIds: [], fieldIds: [] } }, real }),
            commands,
          );
        } finally {
          real.doc.close();
          rmSync(dir, { recursive: true, force: true });
        }
      }),
    );
  });
});
