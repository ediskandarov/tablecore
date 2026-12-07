import { z } from "zod";

import { type FieldType, fieldValue } from "./fieldValue.ts";
import { recordId } from "./ids.ts";
import { engineColumn } from "./names.ts";
import type { FieldShape, FieldShapes, RecordOf } from "./records.ts";
import { type Revision, revision } from "./revision.ts";
import { timestamp } from "./time.ts";

export const pageSizeLimit = 500;

const noValue = z.undefined().optional();

const text = z
  .string()
  .refine((value) => value.isWellFormed(), "Text must not contain lone surrogates");

const someText = text.refine((value) => value !== "", "contains needs some text");

const number = z.number();

const textual = { eq: text, contains: someText, isEmpty: noValue };

const numeric = { eq: number, lt: number, lte: number, gt: number, gte: number };

const dated = { eq: fieldValue.date, before: fieldValue.date, after: fieldValue.date };

const timed = { eq: timestamp, before: timestamp, after: timestamp };

export const operators = {
  text: textual,
  url: textual,
  email: textual,
  number: numeric,
  date: dated,
  checkbox: { eq: z.boolean() },
  link: { includes: recordId, isEmpty: noValue },
} satisfies Record<FieldType, Operators>;

export const engineOperators = {
  [engineColumn.id]: { in: z.array(recordId).max(pageSizeLimit) },
  [engineColumn.createdAt]: timed,
  [engineColumn.updatedAt]: timed,
} satisfies Record<string, Operators>;

type Operators = Readonly<Record<string, z.ZodType>>;

export type Operator =
  | { [T in FieldType]: keyof (typeof operators)[T] }[FieldType]
  | { [C in QueryColumn]: keyof (typeof engineOperators)[C] }[QueryColumn];

export type QueryColumn = keyof typeof engineOperators;

const conditionOf = <const N extends string, const O extends string, V extends z.ZodType>(
  field: N,
  op: O,
  value: V,
) => z.strictObject({ field: z.literal(field), op: z.literal(op), value });

type ConditionsOf<N extends string, O extends Operators> = {
  [K in keyof O & string]: ReturnType<typeof conditionOf<N, K, O[K]>>;
}[keyof O & string];

type FieldConditions<S extends FieldShape> = S extends unknown
  ? S["fieldType"] extends infer T extends FieldType
    ? T extends unknown
      ? ConditionsOf<S["name"], (typeof operators)[T]>
      : never
    : never
  : never;

type ColumnConditions = {
  [C in QueryColumn]: ConditionsOf<C, (typeof engineOperators)[C]>;
}[QueryColumn];

type ConditionSchema<F extends FieldShapes> =
  (F[number] extends infer S extends FieldShape ? FieldConditions<S> : never) | ColumnConditions;

export type SortableName<F extends FieldShapes = FieldShapes> =
  Exclude<F[number], { fieldType: "link" }>["name"] | QueryColumn;

type SortSchema<F extends FieldShapes> = z.ZodObject<
  {
    field: z.ZodType<SortableName<F>, SortableName<F>>;
    desc: z.ZodOptional<z.ZodBoolean>;
  },
  z.core.$strict
>;

export const queryPage = z.strictObject({
  index: z.int().nonnegative(),
  size: z.int().min(1).max(pageSizeLimit),
});

export type QuerySchema<F extends FieldShapes = FieldShapes> = z.ZodObject<
  {
    filter: z.ZodDefault<z.ZodArray<ConditionSchema<F>>>;
    sort: z.ZodDefault<z.ZodArray<SortSchema<F>>>;
    page: typeof queryPage;
    expectedRevision: z.ZodOptional<z.ZodType<Revision, Revision>>;
  },
  z.core.$strict
>;

const nonEmpty = <T>([first, ...rest]: readonly T[]): [T, ...T[]] => {
  if (first === undefined) throw new TypeError("expected at least one item");
  return [first, ...rest];
};

const conditionsOn = (field: string, operatorsOf: Operators) =>
  z.discriminatedUnion(
    "op",
    nonEmpty(Object.entries(operatorsOf).map(([op, value]) => conditionOf(field, op, value))),
  );

const sortedOnce = (keys: readonly { field: unknown }[], ctx: z.RefinementCtx) => {
  const seen = new Set<unknown>();
  for (const [index, { field }] of keys.entries()) {
    if (seen.has(field)) {
      ctx.addIssue({
        code: "custom",
        path: [index, "field"],
        message: "A Query sorts by each Field once",
        input: field,
      });
    }
    seen.add(field);
  }
};

const expectedRevision: z.ZodType = revision.optional();

const columnNames: readonly QueryColumn[] = [
  engineColumn.id,
  engineColumn.createdAt,
  engineColumn.updatedAt,
];

export const querySchemaOf = <const F extends FieldShapes>(fields: F) => {
  const conditions = nonEmpty([
    ...fields.map(({ name, fieldType }) => conditionsOn(name, operators[fieldType])),
    ...columnNames.map((column) => conditionsOn(column, engineOperators[column])),
  ]);
  const condition: z.ZodType = z.discriminatedUnion("field", conditions);
  const sortable: z.ZodType = z.enum([
    ...fields.filter(({ fieldType }) => fieldType !== "link").map(({ name }) => name),
    ...columnNames,
  ]);
  return z.strictObject({
    filter: z.array(condition).default([]),
    sort: z
      .array(z.strictObject({ field: sortable, desc: z.boolean().optional() }))
      .superRefine(sortedOnce)
      .default([]),
    page: queryPage,
    expectedRevision,
  }) as QuerySchema<F>;
};

export type QueryInput<F extends FieldShapes = FieldShapes> = z.input<QuerySchema<F>>;

export type Query<F extends FieldShapes = FieldShapes> = z.output<QuerySchema<F>>;

export type Condition<F extends FieldShapes = FieldShapes> = Query<F>["filter"][number];

export const queryResult = z.strictObject({
  records: z.array(z.unknown()),
  rowCount: z.int().nonnegative(),
  revision,
});

export type QueryResult<F extends FieldShapes = FieldShapes> = {
  [K in keyof z.output<typeof queryResult>]: K extends "records"
    ? RecordOf<F>[]
    : z.output<typeof queryResult>[K];
};
