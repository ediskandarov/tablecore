import { describe, expect, test } from "bun:test";

import type { Document } from "@tablecore/engine";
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

const corruptTasks = (...corruption: string[]) =>
  corruptDocument(tasksTable, () => {}, ...corruption);

const withRecord =
  (then: (doc: Document, result: Created) => void) => (doc: Document, result: Created) => {
    doc.table(result.tableId).apply({ type: "createRecord", values: { done: true } });
    then(doc, result);
  };

describe("checkInvariants() detects a Record that does not conform to its Table's schema", () => {
  test("a checkbox Column holding 2", () => {
    const { result, violations } = corruptTasks(
      `INSERT INTO tasks (done) VALUES (1)`,
      `INSERT INTO tasks (done) VALUES (2)`,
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

  test("a date Column holding nope", () => {
    const { result, violations } = corruptTasks(`INSERT INTO tasks (due) VALUES ('nope')`);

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

  test("Records of a soft-deleted Table are not checked", () => {
    const { violations } = corruptDocument(
      tasksTable,
      withRecord((doc, { tableId }) => doc.apply({ type: "deleteTable", tableId })),
      `UPDATE _table_1 SET done = 2, due = 'nope'`,
    );

    expect(violations).toEqual([]);
  });

  test("Values in a soft-deleted Column are not checked", () => {
    const { violations } = corruptDocument(
      tasksTable,
      withRecord((doc, { fieldIds: [done] }) => {
        if (done !== undefined) doc.apply({ type: "deleteField", fieldId: done });
      }),
      `UPDATE tasks SET _field_1 = 2`,
    );

    expect(violations).toEqual([]);
  });
});
