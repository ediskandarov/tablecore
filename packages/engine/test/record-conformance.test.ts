import { describe, expect, test } from "bun:test";

import { type Document, violation } from "@tablecore/engine";
import type { CreateTableInput, CreateTableResult } from "@tablecore/schema";

import { corruptDocument } from "./support.ts";

const tasksTable = {
  type: "createTable",
  name: "tasks",
  label: "Tasks",
  fields: [
    { name: "done", label: "Done", fieldType: "checkbox" },
    { name: "due", label: "Due", fieldType: "date" },
  ],
} as const satisfies CreateTableInput;

type Created = CreateTableResult<typeof tasksTable.fields>;

const withRecord =
  (then: (doc: Document, result: Created) => Promise<unknown> | void = () => {}) =>
  async (doc: Document, result: Created) => {
    await (await doc.table(result.tableId)).apply({ type: "createRecord", values: { done: true } });
    await then(doc, result);
  };

const withTwoRecords = withRecord(withRecord());

describe("checkInvariants() detects a Record that does not conform to its Table's schema", () => {
  test("a checkbox Column holding 2", async () => {
    const { result, violations } = await corruptDocument(
      tasksTable,
      [`UPDATE tasks SET done = 2 WHERE id = 2`],
      withTwoRecords,
    );

    expect(violations).toEqual<unknown>([
      {
        invariant: "recordConformance",
        tableId: result.tableId,
        recordId: 2,
        issues: [expect.objectContaining({ code: "invalid_value", path: ["done"] })],
      },
    ]);
  });

  test("a date Column holding nope", async () => {
    const { result, violations } = await corruptDocument(
      tasksTable,
      [`UPDATE tasks SET due = 'nope'`],
      withRecord(),
    );

    expect(violations).toEqual<unknown>([
      {
        invariant: "recordConformance",
        tableId: result.tableId,
        recordId: 1,
        issues: [
          expect.objectContaining({
            path: ["due"],
            message: "Date must be a real calendar day as YYYY-MM-DD",
          }),
        ],
      },
    ]);
  });

  test.each([0, -1])("a Row whose id is %p", async (id) => {
    const { result, violations } = await corruptDocument(
      tasksTable,
      [`UPDATE tasks SET id = ${id}`],
      withRecord(),
    );

    expect(violations).toEqual<unknown>([
      {
        invariant: "recordConformance",
        tableId: result.tableId,
        recordId: null,
        issues: [expect.objectContaining({ code: "too_small", path: ["id"] })],
      },
    ]);
  });

  test("the public violation schema accepts a reported recordConformance and requires a Zod issue in issues", async () => {
    const { violations } = await corruptDocument(
      tasksTable,
      [`UPDATE tasks SET done = 2`],
      withRecord(),
    );
    const [reported] = violations;

    expect(violation.safeParse(reported).error).toBeUndefined();
    expect(violation.safeParse({ ...reported, issues: [{ code: "custom" }] }).success).toBe(false);
  });

  test("Records of a soft-deleted Table are not checked", async () => {
    const { violations } = await corruptDocument(
      tasksTable,
      [`UPDATE _table_1 SET done = 2, due = 'nope'`],
      withRecord((doc, { tableId }) => doc.apply({ type: "deleteTable", tableId })),
    );

    expect(violations).toEqual([]);
  });

  test("Values in a soft-deleted Column are not checked", async () => {
    const { violations } = await corruptDocument(
      tasksTable,
      [`UPDATE tasks SET _field_1 = 2`],
      withRecord(async (doc, { fieldIds: [done] }) => {
        if (done !== undefined) await doc.apply({ type: "deleteField", fieldId: done });
      }),
    );

    expect(violations).toEqual([]);
  });
});
