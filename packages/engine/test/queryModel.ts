import { z } from "zod";

const modelValue = z.union([z.string(), z.number(), z.boolean(), z.array(z.number()), z.null()]);

type Value = z.output<typeof modelValue>;

export type ModelRecord = { readonly id: number } & Readonly<Record<string, unknown>>;

export type ModelCondition = { field: string; op: string; value?: unknown };

export type ModelQuery = {
  filter?: readonly ModelCondition[];
  sort?: readonly { field: string; desc?: boolean }[];
  page: { index: number; size: number };
};

export const compareCodePoints = (a: string, b: string) => {
  const left = [...a];
  const right = [...b];
  for (let i = 0; i < Math.min(left.length, right.length); i++) {
    const difference = (left[i]?.codePointAt(0) ?? 0) - (right[i]?.codePointAt(0) ?? 0);
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
};

const valueOf = (record: ModelRecord, field: string) => modelValue.parse(record[field]);

const compareValues = (a: Value, b: Value) => {
  if (typeof a === "string" && typeof b === "string") return compareCodePoints(a, b);
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  throw new Error(`cannot compare ${JSON.stringify(a)} and ${JSON.stringify(b)}`);
};

const ordered = (value: Value, given: unknown, holds: (order: number) => boolean) =>
  value !== null && !Array.isArray(value) && holds(compareValues(value, modelValue.parse(given)));

const matches = (record: ModelRecord, { field, op, value: given }: ModelCondition) => {
  const value = valueOf(record, field);
  switch (op) {
    case "isEmpty":
      return value === null || (Array.isArray(value) && value.length === 0);
    case "eq":
      return value !== null && value === given;
    case "contains":
      return typeof value === "string" && typeof given === "string" && value.includes(given);
    case "includes":
      return Array.isArray(value) && typeof given === "number" && value.includes(given);
    case "in":
      return Array.isArray(given) && given.includes(record.id);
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
      throw new Error(`the model knows no operator ${op}`);
  }
};

const byKeys =
  (keys: readonly { field: string; desc?: boolean }[]) => (a: ModelRecord, b: ModelRecord) => {
    for (const { field, desc } of keys) {
      const left = valueOf(a, field);
      const right = valueOf(b, field);
      if (left === null || right === null) {
        if (left !== right) return left === null ? 1 : -1;
        continue;
      }
      const order = compareValues(left, right);
      if (order !== 0) return desc === true ? -order : order;
    }
    return 0;
  };

export const expectedQuery = <R extends ModelRecord>(records: readonly R[], query: ModelQuery) => {
  const filter = query.filter ?? [];
  const sort = query.sort ?? [];
  const matching = records.filter((record) => filter.every((c) => matches(record, c)));
  const keys = sort.some(({ field }) => field === "id") ? sort : [...sort, { field: "id" }];
  const start = query.page.index * query.page.size;
  return {
    records: matching.toSorted(byKeys(keys)).slice(start, start + query.page.size),
    rowCount: matching.length,
  };
};
