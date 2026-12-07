import { describe, expect, test } from "bun:test";

import { type CreateTableInput, fieldValue } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import {
  acceptedNumber,
  nonNumber,
  rejectedNumber,
  rejectionOf,
  stamped,
  untyped,
  withTable,
} from "./support.ts";

const pricesTable = {
  type: "createTable",
  name: "prices",
  label: "Prices",
  fields: [{ name: "amount", label: "Amount", fieldType: "number" }],
} as const satisfies CreateTableInput;

describe("number", () => {
  test("a number Value written with createRecord reads back", async () => {
    await withTable(pricesTable, async (table) => {
      const { result } = await table.apply({ type: "createRecord", values: { amount: 1.5 } });

      expect(await table.read(result.recordId)).toEqual({
        id: result.recordId,
        version: result.version,
        ...stamped,
        amount: 1.5,
      });
    });
  });

  test("-0 reads back as 0", async () => {
    await withTable(pricesTable, async (table) => {
      const { result } = await table.apply({ type: "createRecord", values: { amount: -0 } });

      expect(Object.is((await table.read(result.recordId))["amount"], 0)).toBe(true);
    });
  });

  test("an integral number reads back as the same number, including ±(2^53−1)", async () => {
    await withTable(pricesTable, async (table) => {
      for (const amount of [0, 1, -1, 42, 9007199254740991, -9007199254740991]) {
        const { result } = await table.apply({ type: "createRecord", values: { amount } });

        expect((await table.read(result.recordId))["amount"]).toBe(amount);
      }
    });
  });

  test("NaN, ±Infinity, |v| > 2^53−1 and non-numbers are rejected, naming the Field", async () => {
    await fc.assert(
      fc.asyncProperty(acceptedNumber, fc.oneof(rejectedNumber, nonNumber), async (before, bad) => {
        await withTable(pricesTable, async (table) => {
          const { result } = await table.apply({
            type: "createRecord",
            values: { amount: before },
          });
          const read = await table.read(result.recordId);

          let error: unknown;
          try {
            await untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { amount: bad },
            });
          } catch (caught) {
            error = caught;
          }

          expect(error).toBeInstanceOf(ZodError);
          expect(error instanceof ZodError && error.issues.map((issue) => issue.path)).toEqual([
            ["values", "amount"],
          ]);
          expect(await table.read(result.recordId)).toEqual(read);
        });
      }),
    );
  });

  test("a numeric string is rejected, not converted", async () => {
    await withTable(pricesTable, async (table) => {
      expect(
        await rejectionOf(() =>
          untyped(table).apply({ type: "createRecord", values: { amount: "10" } }),
        ),
      ).toBeInstanceOf(ZodError);
    });
  });

  test("round-trip fidelity: a write is rejected and changes nothing, or reads back normalized", async () => {
    const normalize = fieldValue.number.nullable();
    const anyInput = fc.oneof(acceptedNumber, rejectedNumber, nonNumber, fc.constant(null));

    await fc.assert(
      fc.asyncProperty(fc.option(acceptedNumber), anyInput, async (before, input) => {
        await withTable(pricesTable, async (table, doc) => {
          const { result } = await table.apply({
            type: "createRecord",
            values: { amount: before },
          });
          expect(await doc.checkInvariants()).toEqual([]);
          const previous = await table.read(result.recordId);

          let rejected = false;
          try {
            await untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { amount: input },
            });
          } catch (error) {
            expect(error).toBeInstanceOf(ZodError);
            rejected = true;
          }

          const read = await table.read(result.recordId);
          if (rejected) {
            expect(read).toEqual(previous);
          } else {
            expect(read["amount"]).toBe(normalize.parse(input));
            expect(read["amount"]).toBe(normalize.parse(read["amount"]));
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
