import { describe, expect, test } from "bun:test";

import { type CreateTableInput, fieldValue } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import { notADate, realDay, stamped, untyped, withTable } from "./support.ts";

const eventsTable = {
  type: "createTable",
  name: "events",
  label: "Events",
  fields: [
    { name: "due", label: "Due", fieldType: "date" },
    { name: "start", label: "Start", fieldType: "date" },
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

describe("date", () => {
  test("a date Value written with createRecord reads back", () => {
    withTable(eventsTable, (table, doc) => {
      const { result } = table.apply({ type: "createRecord", values: { due: "2024-02-29" } });

      expect(table.read(result.recordId)).toEqual<unknown>({
        id: result.recordId,
        version: result.version,
        ...stamped,
        due: "2024-02-29",
        start: null,
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("any real day of years 0001–9999, including leap days, reads back exactly", () => {
    fc.assert(
      fc.property(realDay, (day) => {
        withTable(eventsTable, (table) => {
          const { result } = table.apply({ type: "createRecord", values: {} });
          table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { due: day },
          });

          expect<unknown>(table.read(result.recordId)["due"]).toBe(day);
        });
      }),
    );
  });

  test("an impossible day, a date-time, another format or a non-string is rejected, naming the Field", () => {
    fc.assert(
      fc.property(fc.option(realDay), notADate, (before, bad) => {
        withTable(eventsTable, (table) => {
          const { result } = table.apply({ type: "createRecord", values: { due: before } });
          const read = table.read(result.recordId);

          const error = rejection(() =>
            untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { due: bad },
            }),
          );

          expect(error).toBeInstanceOf(ZodError);
          expect(error instanceof ZodError && error.issues.map((issue) => issue.path)).toEqual([
            ["values", "due"],
          ]);
          expect(table.read(result.recordId)).toEqual(read);
        });
      }),
    );
  });

  test("null clears a Value", () => {
    fc.assert(
      fc.property(realDay, (day) => {
        withTable(eventsTable, (table) => {
          const { result } = table.apply({ type: "createRecord", values: { due: day } });
          table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { due: null },
          });

          expect(table.read(result.recordId)["due"]).toBeNull();
        });
      }),
    );
  });

  test("round-trip fidelity: a write is rejected and changes nothing, or reads back normalized", () => {
    const normalize = fieldValue.date.nullable();
    const anyInput = fc.oneof(realDay, notADate, fc.constant(null));

    fc.assert(
      fc.property(fc.option(realDay), anyInput, (before, input) => {
        withTable(eventsTable, (table, doc) => {
          const { result } = table.apply({ type: "createRecord", values: { due: before } });
          expect(doc.checkInvariants()).toEqual([]);
          const previous = table.read(result.recordId);

          let rejected = false;
          try {
            untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { due: input },
            });
          } catch (error) {
            expect(error).toBeInstanceOf(ZodError);
            rejected = true;
          }

          const read = table.read(result.recordId);
          if (rejected) {
            expect(read).toEqual(previous);
          } else {
            expect<unknown>(read["due"]).toBe(normalize.parse(input));
            expect<unknown>(read["due"]).toBe(normalize.parse(read["due"]));
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
