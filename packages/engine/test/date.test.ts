import { describe, expect, test } from "bun:test";

import { type Document, openDocument, type Table } from "@tablecore/engine";
import { fieldValue } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import { nonString } from "./support.ts";

const withEvents = (run: (table: Table, doc: Document) => void) => {
  const doc = openDocument(":memory:");
  try {
    const { result } = doc.apply({
      type: "createTable",
      name: "events",
      label: "Events",
      fields: [
        { name: "due", label: "Due", fieldType: "date" },
        { name: "start", label: "Start", fieldType: "date" },
      ],
    });
    run(doc.table(result.tableId), doc);
  } finally {
    doc.close();
  }
};

const isRealDay = (text: string) => {
  const date = new Date(`${text}T00:00:00.000Z`);
  return (
    !text.startsWith("0000") &&
    !Number.isNaN(date.getTime()) &&
    date.toISOString() === `${text}T00:00:00.000Z`
  );
};

const pad = (value: number, length: number) => String(value).padStart(length, "0");

const realDay = fc.oneof(
  fc
    .date({
      min: new Date("0001-01-01T00:00:00.000Z"),
      max: new Date("9999-12-31T23:59:59.999Z"),
      noInvalidDate: true,
    })
    .map((date) => date.toISOString().slice(0, 10)),
  fc.constantFrom("2024-02-29", "2000-02-29", "0004-02-29", "0001-01-01", "9999-12-31"),
);

const impossibleDay = fc.oneof(
  fc
    .tuple(
      fc.integer({ min: 0, max: 9999 }),
      fc.integer({ min: 0, max: 99 }),
      fc.integer({ min: 0, max: 99 }),
    )
    .map(([year, month, day]) => `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`)
    .filter((text) => !isRealDay(text)),
  fc.constantFrom(
    "2026-02-29",
    "2026-02-30",
    "1900-02-29",
    "2100-02-29",
    "2026-04-31",
    "2026-13-01",
    "2026-00-10",
    "2026-01-00",
    "2026-01-32",
    "0000-01-01",
    "0000-02-29",
  ),
);

const isoDateTime = fc.oneof(
  fc.date({ noInvalidDate: true }).map((date) => date.toISOString()),
  fc.constantFrom(
    "2024-02-29T00:00:00Z",
    "2024-02-29T00:00:00.000Z",
    "2024-02-29T00:00:00.000+02:00",
    "2024-02-29T23:59",
    "2024-02-29 00:00:00",
  ),
);

const otherFormat = fc.oneof(
  fc.string().filter((text) => !isRealDay(text)),
  fc.constantFrom(
    "",
    "2024-2-9",
    "24-02-29",
    "2024/02/29",
    "29.02.2024",
    "20240229",
    "+002024-02-29",
    "-000001-01-01",
    "10000-01-01",
    " 2024-02-29",
    "2024-02-29 ",
    "2024-02-29\n",
    "2024-02-29Z",
    "２０２４-０２-２９",
  ),
);

const notADate = fc.oneof(impossibleDay, isoDateTime, otherFormat, nonString);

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
    withEvents((table, doc) => {
      const { result } = table.apply({ type: "createRecord", values: { due: "2024-02-29" } });

      expect(table.read(result.recordId)).toEqual({
        id: result.recordId,
        due: "2024-02-29",
        start: null,
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("any real day of years 0001–9999, including leap days, reads back exactly", () => {
    fc.assert(
      fc.property(realDay, (day) => {
        withEvents((table) => {
          const { result } = table.apply({ type: "createRecord", values: {} });
          table.apply({ type: "updateRecord", recordId: result.recordId, values: { due: day } });

          expect(table.read(result.recordId)["due"]).toBe(day);
        });
      }),
    );
  });

  test("an impossible day, a date-time, another format or a non-string is rejected, naming the Field", () => {
    fc.assert(
      fc.property(fc.option(realDay), notADate, (before, bad) => {
        withEvents((table) => {
          const { result } = table.apply({ type: "createRecord", values: { due: before } });
          const read = table.read(result.recordId);

          const error = rejection(() =>
            table.apply({ type: "updateRecord", recordId: result.recordId, values: { due: bad } }),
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
        withEvents((table) => {
          const { result } = table.apply({ type: "createRecord", values: { due: day } });
          table.apply({ type: "updateRecord", recordId: result.recordId, values: { due: null } });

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
        withEvents((table, doc) => {
          const { result } = table.apply({ type: "createRecord", values: { due: before } });
          expect(doc.checkInvariants()).toEqual([]);
          const previous = table.read(result.recordId);

          let rejected = false;
          try {
            table.apply({
              type: "updateRecord",
              recordId: result.recordId,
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
            expect(read["due"]).toBe(normalize.parse(input));
            expect(read["due"]).toBe(normalize.parse(read["due"]));
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
