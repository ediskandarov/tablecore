import {
  engineColumn,
  engineOperators,
  type FieldType,
  type Operator,
  operators,
  type QueryColumn,
  type TableMetadata,
} from "@tablecore/schema";
import { z } from "zod";

export type ColumnType = FieldType | QueryColumn;

export type GridColumn = { readonly id: string; readonly type: ColumnType };

const queryColumns: readonly QueryColumn[] = [
  engineColumn.id,
  engineColumn.createdAt,
  engineColumn.updatedAt,
];

export const gridColumnsOf = (table: TableMetadata): GridColumn[] => [
  ...table.fields.map(({ name, fieldType }) => ({ id: name, type: fieldType })),
  ...queryColumns.map((column) => ({ id: column, type: column })),
];

const isQueryColumn = (type: ColumnType): type is QueryColumn =>
  queryColumns.some((column) => column === type);

const operatorSchemas = (type: ColumnType): Readonly<Record<string, z.ZodType>> =>
  isQueryColumn(type) ? engineOperators[type] : operators[type];

const isOperator = (op: string): op is Operator =>
  [...Object.values(operators), ...Object.values(engineOperators)].some((schemas) => op in schemas);

export const operatorsOf = (type: ColumnType): Operator[] =>
  Object.keys(operatorSchemas(type)).filter(isOperator);

export type Condition = { readonly op: string; readonly value?: unknown };

export type Part = { condition: Condition; at: (string | number)[]; whole: boolean };

const explicit = z
  .array(z.strictObject({ op: z.string(), value: z.unknown().optional() }))
  .transform((items) =>
    items.map(({ op, value }, index): Part => ({
      condition: value === undefined ? { op } : { op, value },
      at: [index],
      whole: true,
    })),
  );

const contains = z
  .string()
  .transform((value): Part[] =>
    value === "" ? [] : [{ condition: { op: "contains", value }, at: [], whole: false }],
  );

const bound = z.number().optional();

const range = z
  .tuple([bound, bound])
  .transform(([min, max]) => [
    ...(min === undefined ? [] : [{ condition: { op: "gte", value: min }, at: [0], whole: false }]),
    ...(max === undefined ? [] : [{ condition: { op: "lte", value: max }, at: [1], whole: false }]),
  ]);

const checked = z
  .boolean()
  .transform((value): Part[] => [{ condition: { op: "eq", value }, at: [], whole: false }]);

export const filterValueOf = (type: ColumnType): z.ZodType<Part[]> => {
  switch (type) {
    case "text":
    case "url":
    case "email":
      return z.union([contains, explicit]);
    case "number":
      return z.union([range, explicit]);
    case "checkbox":
      return z.union([checked, explicit]);
    case "date":
    case "link":
    case "id":
    case "created_at":
    case "updated_at":
      return explicit;
  }
};

export const nonEmpty = <T>([first, ...rest]: readonly T[]): [T, ...T[]] => {
  if (first === undefined) throw new TypeError("expected at least one item");
  return [first, ...rest];
};

export const onlyOnce =
  (message: string) => (items: readonly { id: unknown }[], ctx: z.RefinementCtx) => {
    const seen = new Set<unknown>();
    for (const [index, { id }] of items.entries()) {
      if (seen.has(id)) ctx.addIssue({ code: "custom", path: [index, "id"], message, input: id });
      seen.add(id);
    }
  };

export const pathOf = ({ at, whole }: Part, rest: readonly PropertyKey[]) => [
  ...at,
  ...(whole ? rest : []),
];

export const resolverOf = (type: ColumnType) => {
  const filterValue = filterValueOf(type);
  const condition = z.discriminatedUnion(
    "op",
    nonEmpty(
      Object.entries(operatorSchemas(type)).map(([op, value]) =>
        z.strictObject({ op: z.literal(op), value }),
      ),
    ),
  );
  return (value: unknown): Condition[] => {
    const parts = filterValue.parse(value);
    const issues = parts.flatMap((part) => {
      const parsed = condition.safeParse(part.condition);
      return parsed.success
        ? []
        : parsed.error.issues.map((issue) => ({ ...issue, path: pathOf(part, issue.path) }));
    });
    if (issues.length > 0) throw new z.ZodError(issues);
    return parts.map(({ condition }) => condition);
  };
};

export const compareCodePoints = (a: string, b: string) => {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const left = a.codePointAt(i) ?? 0;
    const right = b.codePointAt(j) ?? 0;
    if (left !== right) return left - right;
    i += left > 0xffff ? 2 : 1;
    j += right > 0xffff ? 2 : 1;
  }
  return a.length - i - (b.length - j);
};

export const compareValues = (a: unknown, b: unknown) => {
  if (typeof a === "string" && typeof b === "string") return compareCodePoints(a, b);
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  return 0;
};

const ordered = (value: unknown, given: unknown, holds: (order: number) => boolean) =>
  value !== undefined && !Array.isArray(value) && holds(compareValues(value, given));

export const holds = ({ op, value: given }: Condition, value: unknown) => {
  switch (op) {
    case "isEmpty":
      return value === undefined || (Array.isArray(value) && value.length === 0);
    case "eq":
      return value !== undefined && value === given;
    case "contains":
      return typeof value === "string" && typeof given === "string" && value.includes(given);
    case "includes":
    case "in": {
      const [list, item] = op === "in" ? [given, value] : [value, given];
      return Array.isArray(list) && list.includes(item);
    }
    case "lt":
    case "before":
      return ordered(value, given, (order) => order < 0);
    case "lte":
      return ordered(value, given, (order) => order <= 0);
    case "gt":
    case "after":
      return ordered(value, given, (order) => order > 0);
    case "gte":
      return ordered(value, given, (order) => order >= 0);
    default:
      return false;
  }
};
