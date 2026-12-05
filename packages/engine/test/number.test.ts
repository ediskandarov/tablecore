import { describe, expect, test } from "bun:test";

import { type Document, openDocument, type Table } from "@tablecore/engine";
import { fieldValue } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

const withPrices = (run: (table: Table, doc: Document) => void) => {
  const doc = openDocument(":memory:");
  try {
    const { result } = doc.apply({
      type: "createTable",
      name: "prices",
      label: "Prices",
      fields: [{ name: "amount", label: "Amount", fieldType: "number" }],
    });
    run(doc.table(result.tableId), doc);
  } finally {
    doc.close();
  }
};

const limit = Number.MAX_SAFE_INTEGER;

const acceptedNumber = fc.oneof(
  fc.double({ min: -limit, max: limit, noNaN: true }),
  fc.integer(),
  fc.constantFrom(0, -0, 1, -1, limit, -limit, 0.1, Number.MIN_VALUE, -Number.MIN_VALUE),
);

const rejectedNumber = fc.oneof(
  fc.constantFrom(NaN, Infinity, -Infinity, limit + 1, -(limit + 1), 1e20, Number.MAX_VALUE),
  fc.double({ min: limit + 1, noNaN: true }),
  fc.double({ max: -(limit + 1), noNaN: true }),
);

const nonNumber = fc
  .anything({ withBigInt: true, withDate: true, withMap: true, withSet: true })
  .filter((value) => typeof value !== "number" && value !== null && value !== undefined);

describe("number", () => {
  test("a number Value written with createRecord reads back", () => {
    withPrices((table) => {
      const { result } = table.apply({ type: "createRecord", values: { amount: 1.5 } });

      expect(table.read(result.recordId)).toEqual({ id: result.recordId, amount: 1.5 });
    });
  });

  test("-0 reads back as 0", () => {
    withPrices((table) => {
      const { result } = table.apply({ type: "createRecord", values: { amount: -0 } });

      expect(Object.is(table.read(result.recordId)["amount"], 0)).toBe(true);
    });
  });

  test("an integral number reads back as the same number, including ±(2^53−1)", () => {
    withPrices((table) => {
      for (const amount of [0, 1, -1, 42, 9007199254740991, -9007199254740991]) {
        const { result } = table.apply({ type: "createRecord", values: { amount } });

        expect(table.read(result.recordId)["amount"]).toBe(amount);
      }
    });
  });

  test("NaN, ±Infinity, |v| > 2^53−1 and non-numbers are rejected, naming the Field", () => {
    fc.assert(
      fc.property(acceptedNumber, fc.oneof(rejectedNumber, nonNumber), (before, bad) => {
        withPrices((table) => {
          const { result } = table.apply({ type: "createRecord", values: { amount: before } });
          const read = table.read(result.recordId);

          let error: unknown;
          try {
            table.apply({
              type: "updateRecord",
              recordId: result.recordId,
              values: { amount: bad },
            });
          } catch (caught) {
            error = caught;
          }

          expect(error).toBeInstanceOf(ZodError);
          expect(error instanceof ZodError && error.issues.map((issue) => issue.path)).toEqual([
            ["values", "amount"],
          ]);
          expect(table.read(result.recordId)).toEqual(read);
        });
      }),
    );
  });

  test("a numeric string is rejected, not converted", () => {
    withPrices((table) => {
      expect(() => table.apply({ type: "createRecord", values: { amount: "10" } })).toThrow(
        ZodError,
      );
    });
  });

  test("round-trip fidelity: a write is rejected and changes nothing, or reads back normalized", () => {
    const normalize = fieldValue.number.nullable();
    const anyInput = fc.oneof(acceptedNumber, rejectedNumber, nonNumber, fc.constant(null));

    fc.assert(
      fc.property(fc.option(acceptedNumber), anyInput, (before, input) => {
        withPrices((table, doc) => {
          const { result } = table.apply({ type: "createRecord", values: { amount: before } });
          expect(doc.checkInvariants()).toEqual([]);
          const previous = table.read(result.recordId);

          let rejected = false;
          try {
            table.apply({
              type: "updateRecord",
              recordId: result.recordId,
              values: { amount: input },
            });
          } catch (error) {
            expect(error).toBeInstanceOf(ZodError);
            rejected = true;
          }

          const read = table.read(result.recordId);
          if (rejected) {
            expect(read).toEqual(previous);
          } else {
            expect(read["amount"]).toBe(normalize.parse(input));
            expect(read["amount"]).toBe(normalize.parse(read["amount"]));
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
