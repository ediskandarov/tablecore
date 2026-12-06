import { describe, expect, test } from "bun:test";

import { type CreateTableInput, fieldValue } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import { nonBoolean, stamped, untyped, withTable } from "./support.ts";

const tasksTable = {
  type: "createTable",
  name: "tasks",
  label: "Tasks",
  fields: [
    { name: "done", label: "Done", fieldType: "checkbox" },
    { name: "urgent", label: "Urgent", fieldType: "checkbox" },
  ],
} as const satisfies CreateTableInput;

const rejection = (write: () => unknown) => {
  try {
    write();
  } catch (error) {
    return error;
  }
  throw new Error("expected the write to be rejected");
};

describe("checkbox", () => {
  test("a checkbox Value written with createRecord reads back as a boolean", () => {
    withTable(tasksTable, (table) => {
      const { result } = table.apply({ type: "createRecord", values: { done: true } });

      expect(table.read(result.recordId)).toEqual({
        id: result.recordId,
        version: result.version,
        ...stamped,
        done: true,
        urgent: null,
      });
    });
  });

  test("true and false written with updateRecord read back as booleans", () => {
    fc.assert(
      fc.property(fc.boolean(), (checked) => {
        withTable(tasksTable, (table) => {
          const { result } = table.apply({ type: "createRecord", values: {} });
          table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { done: checked },
          });

          expect(table.read(result.recordId)["done"]).toBe(checked);
        });
      }),
    );
  });

  test("a non-boolean, including 0 and 1, is rejected naming the Field and changes nothing", () => {
    fc.assert(
      fc.property(fc.option(fc.boolean()), nonBoolean, (before, bad) => {
        withTable(tasksTable, (table) => {
          const { result } = table.apply({ type: "createRecord", values: { done: before } });
          const read = table.read(result.recordId);

          const error = rejection(() =>
            untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { done: bad },
            }),
          );

          expect(error).toBeInstanceOf(ZodError);
          expect(error instanceof ZodError && error.issues.map((issue) => issue.path)).toEqual([
            ["values", "done"],
          ]);
          expect(table.read(result.recordId)).toEqual(read);
        });
      }),
    );
  });

  test("null clears a Value", () => {
    fc.assert(
      fc.property(fc.boolean(), (checked) => {
        withTable(tasksTable, (table) => {
          const { result } = table.apply({ type: "createRecord", values: { done: checked } });
          table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { done: null },
          });

          expect(table.read(result.recordId)["done"]).toBeNull();
        });
      }),
    );
  });

  test("a Field never written has no Value, distinct from false", () => {
    withTable(tasksTable, (table) => {
      const unwritten = table.apply({ type: "createRecord", values: {} }).result.recordId;
      const unchecked = table.apply({ type: "createRecord", values: { done: false } }).result
        .recordId;

      expect(table.read(unwritten)["done"]).toBeNull();
      expect(table.read(unchecked)["done"]).toBe(false);
    });
  });

  test("round-trip fidelity: a write is rejected and changes nothing, or reads back normalized", () => {
    const normalize = fieldValue.checkbox.nullable();
    const anyInput = fc.oneof(fc.boolean(), nonBoolean, fc.constant(null));

    fc.assert(
      fc.property(fc.option(fc.boolean()), anyInput, (before, input) => {
        withTable(tasksTable, (table, doc) => {
          const { result } = table.apply({ type: "createRecord", values: { done: before } });
          expect(doc.checkInvariants()).toEqual([]);
          const previous = table.read(result.recordId);

          let rejected = false;
          try {
            untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { done: input },
            });
          } catch (error) {
            expect(error).toBeInstanceOf(ZodError);
            rejected = true;
          }

          const read = table.read(result.recordId);
          if (rejected) {
            expect(read).toEqual(previous);
          } else {
            expect(read["done"]).toBe(normalize.parse(input));
            expect(read["done"]).toBe(normalize.parse(read["done"]));
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
