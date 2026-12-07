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

const rejection = async (write: () => Promise<unknown>) => {
  try {
    await write();
  } catch (error) {
    return error;
  }
  throw new Error("expected the write to be rejected");
};

describe("date", () => {
  test("a date Value written with createRecord reads back", async () => {
    await withTable(eventsTable, async (table, doc) => {
      const { result } = await table.apply({ type: "createRecord", values: { due: "2024-02-29" } });

      expect(await table.read(result.recordId)).toEqual<unknown>({
        id: result.recordId,
        version: result.version,
        ...stamped,
        due: "2024-02-29",
        start: null,
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("any real day of years 0001–9999, including leap days, reads back exactly", async () => {
    await fc.assert(
      fc.asyncProperty(realDay, async (day) => {
        await withTable(eventsTable, async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: {} });
          await table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { due: day },
          });

          expect<unknown>((await table.read(result.recordId))["due"]).toBe(day);
        });
      }),
    );
  });

  test("an impossible day, a date-time, another format or a non-string is rejected, naming the Field", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(realDay), notADate, async (before, bad) => {
        await withTable(eventsTable, async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: { due: before } });
          const read = await table.read(result.recordId);

          const error = await rejection(() =>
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
          expect(await table.read(result.recordId)).toEqual(read);
        });
      }),
    );
  });

  test("null clears a Value", async () => {
    await fc.assert(
      fc.asyncProperty(realDay, async (day) => {
        await withTable(eventsTable, async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: { due: day } });
          await table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { due: null },
          });

          expect((await table.read(result.recordId))["due"]).toBeNull();
        });
      }),
    );
  });

  test("round-trip fidelity: a write is rejected and changes nothing, or reads back normalized", async () => {
    const normalize = fieldValue.date.nullable();
    const anyInput = fc.oneof(realDay, notADate, fc.constant(null));

    await fc.assert(
      fc.asyncProperty(fc.option(realDay), anyInput, async (before, input) => {
        await withTable(eventsTable, async (table, doc) => {
          const { result } = await table.apply({ type: "createRecord", values: { due: before } });
          expect(await doc.checkInvariants()).toEqual([]);
          const previous = await table.read(result.recordId);

          let rejected = false;
          try {
            await untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { due: input },
            });
          } catch (error) {
            expect(error).toBeInstanceOf(ZodError);
            rejected = true;
          }

          const read = await table.read(result.recordId);
          if (rejected) {
            expect(read).toEqual(previous);
          } else {
            expect<unknown>(read["due"]).toBe(normalize.parse(input));
            expect<unknown>(read["due"]).toBe(normalize.parse(read["due"]));
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
