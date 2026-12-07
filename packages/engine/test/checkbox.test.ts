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

const rejection = async (write: () => Promise<unknown>) => {
  try {
    await write();
  } catch (error) {
    return error;
  }
  throw new Error("expected the write to be rejected");
};

describe("checkbox", () => {
  test("a checkbox Value written with createRecord reads back as a boolean", async () => {
    await withTable(tasksTable, async (table) => {
      const { result } = await table.apply({ type: "createRecord", values: { done: true } });

      expect(await table.read(result.recordId)).toEqual({
        id: result.recordId,
        version: result.version,
        ...stamped,
        done: true,
        urgent: null,
      });
    });
  });

  test("true and false written with updateRecord read back as booleans", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), async (checked) => {
        await withTable(tasksTable, async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: {} });
          await table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { done: checked },
          });

          expect((await table.read(result.recordId))["done"]).toBe(checked);
        });
      }),
    );
  });

  test("a non-boolean, including 0 and 1, is rejected naming the Field and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(fc.boolean()), nonBoolean, async (before, bad) => {
        await withTable(tasksTable, async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: { done: before } });
          const read = await table.read(result.recordId);

          const error = await rejection(() =>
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
          expect(await table.read(result.recordId)).toEqual(read);
        });
      }),
    );
  });

  test("null clears a Value", async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), async (checked) => {
        await withTable(tasksTable, async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: { done: checked } });
          await table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { done: null },
          });

          expect((await table.read(result.recordId))["done"]).toBeNull();
        });
      }),
    );
  });

  test("a Field never written has no Value, distinct from false", async () => {
    await withTable(tasksTable, async (table) => {
      const unwritten = (await table.apply({ type: "createRecord", values: {} })).result.recordId;
      const unchecked = (await table.apply({ type: "createRecord", values: { done: false } }))
        .result.recordId;

      expect((await table.read(unwritten))["done"]).toBeNull();
      expect((await table.read(unchecked))["done"]).toBe(false);
    });
  });

  test("round-trip fidelity: a write is rejected and changes nothing, or reads back normalized", async () => {
    const normalize = fieldValue.checkbox.nullable();
    const anyInput = fc.oneof(fc.boolean(), nonBoolean, fc.constant(null));

    await fc.assert(
      fc.asyncProperty(fc.option(fc.boolean()), anyInput, async (before, input) => {
        await withTable(tasksTable, async (table, doc) => {
          const { result } = await table.apply({ type: "createRecord", values: { done: before } });
          expect(await doc.checkInvariants()).toEqual([]);
          const previous = await table.read(result.recordId);

          let rejected = false;
          try {
            await untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { done: input },
            });
          } catch (error) {
            expect(error).toBeInstanceOf(ZodError);
            rejected = true;
          }

          const read = await table.read(result.recordId);
          if (rejected) {
            expect(read).toEqual(previous);
          } else {
            expect(read["done"]).toBe(normalize.parse(input));
            expect(read["done"]).toBe(normalize.parse(read["done"]));
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
