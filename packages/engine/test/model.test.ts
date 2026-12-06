import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Document, openDocument, UnknownIdError } from "@tablecore/engine";
import { type FieldId, type FieldType, fieldType, type TableId, tableId } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

type FieldModel = { id: FieldId; name: string; label: string; fieldType: FieldType };
type TableModel = { id: TableId; name: string; label: string; fields: FieldModel[] };
type Model = { tables: TableModel[] };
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
  tableId.parse(Math.max(0, ...model.tables.map(({ id }) => id)) + 1);

abstract class SchemaCommand implements fc.Command<Model, Real> {
  check = () => true;

  run(model: Model, real: Real) {
    this.act(model, real);
    expect(real.doc.schema()).toEqual<unknown>(model);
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
          fc.modelRun(() => ({ model: { tables: [] }, real }), commands);
        } finally {
          real.doc.close();
          rmSync(dir, { recursive: true, force: true });
        }
      }),
    );
  });
});
