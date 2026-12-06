import { describe, expect, test } from "bun:test";

import {
  ClockError,
  ConflictError,
  type Document,
  openDocument,
  type Table,
  UnknownIdError,
} from "@tablecore/engine";
import {
  createRecordResult,
  type CreateTableResult,
  type RecordId,
  recordId,
  type Seq,
  type Timestamp,
  timestamp,
  type Version,
} from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import {
  corruptDocument,
  earliestReading,
  latestReading,
  notATimestamp,
  notesTable,
  rejectionOf,
  testTime,
  untyped,
  untypedOpen,
  validReading,
  validTimestamp,
  versionAt,
  withTempFile,
} from "./support.ts";

type Notes = Table<typeof notesTable.fields>;

const at = (iso: string) => timestamp.parse(iso);

const settable = (iso: string, { step = 0 } = {}) => {
  let reading: unknown = Date.parse(iso);
  let reads = 0;
  return {
    read: (): unknown => {
      reads += 1;
      const current = reading;
      if (typeof reading === "number") reading += step;
      return current;
    },
    set: (next: string | number) => {
      reading = typeof next === "number" ? next : Date.parse(next);
    },
    break: (next: unknown) => {
      reading = next;
    },
    reads: () => reads,
  };
};

type Clock = ReturnType<typeof settable>;

const openWith = (path: string, clock: Clock) =>
  untypedOpen({ openDocument }).openDocument(path, { clock: clock.read });

const withClock = (
  start: string | Clock,
  run: (doc: Document, notes: Notes, clock: Clock) => void,
) => {
  const clock = typeof start === "string" ? settable(start) : start;
  const doc = openWith(":memory:", clock);
  try {
    run(doc, doc.table(doc.apply(notesTable).result.tableId), clock);
  } finally {
    doc.close();
  }
};

const notesIdOf = (doc: Document) => {
  const tableId = doc.schema().tables[0]?.id;
  if (tableId === undefined) throw new Error("the notes Table exists");
  return tableId;
};

const timesOf = ({ created_at, updated_at }: { created_at: Timestamp; updated_at: Timestamp }) => ({
  created_at,
  updated_at,
});

describe("Timestamp", () => {
  test("accepts ISO 8601 UTC with milliseconds in years 0001–9999", () => {
    fc.assert(
      fc.property(validTimestamp, (text) => {
        expect<string>(timestamp.parse(text)).toBe(text);
      }),
    );
  });

  test("rejects any other text or value", () => {
    fc.assert(
      fc.property(notATimestamp, (value) => {
        expect(timestamp.safeParse(value).success).toBe(false);
      }),
    );
  });
});

describe("Record timestamps", () => {
  test("createRecord gives a Record created_at and updated_at from the Document's clock", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc, notes, clock) => {
      clock.set("2026-03-01T10:00:01.250Z");
      const { recordId } = notes.apply({ type: "createRecord", values: { title: "a" } }).result;

      const read = notes.read(recordId);
      expect(timesOf(read)).toEqual({
        created_at: at("2026-03-01T10:00:01.250Z"),
        updated_at: at("2026-03-01T10:00:01.250Z"),
      });
      expect(notes.recordSchema().parse(read)).toEqual(read);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("updateRecord moves updated_at to its time and leaves created_at", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc, notes, clock) => {
      const { recordId, version } = notes.apply({ type: "createRecord", values: {} }).result;
      clock.set("2026-03-02T08:30:00.000Z");

      notes.apply({ type: "updateRecord", recordId, expectedVersion: version, values: {} });

      expect(timesOf(notes.read(recordId))).toEqual({
        created_at: at("2026-03-01T10:00:00.000Z"),
        updated_at: at("2026-03-02T08:30:00.000Z"),
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("a refused write changes no time", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc, notes, clock) => {
      const { recordId } = notes.apply({ type: "createRecord", values: {} }).result;
      clock.set("2026-03-05T00:00:00.000Z");

      expect(
        rejectionOf(() =>
          notes.apply({
            type: "updateRecord",
            recordId,
            expectedVersion: versionAt(99),
            values: { title: "x" },
          }),
        ),
      ).toBeInstanceOf(ConflictError);
      clock.set("2026-03-03T00:00:00.000Z");
      const later = notes.apply({ type: "createRecord", values: {} }).result.recordId;

      expect(notes.read(recordId).updated_at).toBe(at("2026-03-01T10:00:00.000Z"));
      expect(notes.read(later).created_at).toBe(at("2026-03-03T00:00:00.000Z"));
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("renames, adding and deleting Fields leave the times of Records alone", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc, notes, clock) => {
      const { recordId } = notes.apply({ type: "createRecord", values: { title: "a" } }).result;
      const before = timesOf(notes.read(recordId));
      const [table] = doc.schema().tables;
      if (table === undefined) throw new Error("the notes Table exists");
      const [title, body] = table.fields;
      if (title === undefined || body === undefined) throw new Error("notes has two Fields");

      clock.set("2026-04-01T00:00:00.000Z");
      doc.apply({ type: "renameTable", tableId: table.id, label: "Memos" });
      doc.apply({ type: "renameField", fieldId: title.id, name: "headline" });
      doc.apply({
        type: "addField",
        tableId: table.id,
        name: "extra",
        label: "Extra",
        fieldType: "number",
      });
      const deleted = doc.apply({ type: "deleteField", fieldId: body.id });
      doc.apply({ type: "undo", seq: deleted.seq });

      expect(timesOf(notes.read(recordId))).toEqual(before);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("a schema Operation still moves the Document's clock, so later Records are not older", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc, notes, clock) => {
      const [table] = doc.schema().tables;
      if (table === undefined) throw new Error("the notes Table exists");
      clock.set("2026-06-01T00:00:00.000Z");
      doc.apply({ type: "renameTable", tableId: table.id, label: "Memos" });
      clock.set("2026-05-01T00:00:00.000Z");

      const { recordId } = notes.apply({ type: "createRecord", values: {} }).result;

      expect(notes.read(recordId).created_at).toBe(at("2026-06-01T00:00:00.000Z"));
    });
  });

  test("a batch gives every Record it writes the batch's one time", () => {
    withClock(settable("2026-03-01T10:00:00.000Z", { step: 1 }), (doc, notes, clock) => {
      const old = notes.apply({ type: "createRecord", values: {} }).result;
      const untouched = notes.apply({ type: "createRecord", values: {} }).result.recordId;
      clock.set("2026-03-09T12:00:00.000Z");

      const batch = notes.apply({
        type: "batch",
        operations: [
          { type: "createRecord", values: { title: "new" } },
          {
            type: "updateRecord",
            recordId: old.recordId,
            expectedVersion: old.version,
            values: { title: "changed" },
          },
          { type: "createRecord", values: {} },
        ],
      });
      const [first, , third] = batch.result;

      expect(
        [first.recordId, old.recordId, third.recordId].map((id) => timesOf(notes.read(id))),
      ).toEqual([
        { created_at: at("2026-03-09T12:00:00.000Z"), updated_at: at("2026-03-09T12:00:00.000Z") },
        { created_at: at("2026-03-01T10:00:00.001Z"), updated_at: at("2026-03-09T12:00:00.000Z") },
        { created_at: at("2026-03-09T12:00:00.000Z"), updated_at: at("2026-03-09T12:00:00.000Z") },
      ]);
      expect(notes.read(untouched).updated_at).toBe(at("2026-03-01T10:00:00.002Z"));
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("a Link write moves updated_at of the Record holding it, not of the Records it points at", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc, notes, clock) => {
      const target = notes.apply({ type: "createRecord", values: {} }).result.recordId;
      const tasksId = doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [
          {
            name: "notes",
            label: "Notes",
            fieldType: "link",
            targetTableId: notesIdOf(doc),
          },
        ],
      }).result.tableId;
      const tasks = doc.table(tasksId);
      const task = tasks.apply({ type: "createRecord", values: {} }).result;
      clock.set("2026-03-04T00:00:00.000Z");

      tasks.apply({
        type: "updateRecord",
        recordId: task.recordId,
        expectedVersion: task.version,
        values: { notes: [target] },
      });

      expect(timesOf(tasks.read(task.recordId))).toEqual({
        created_at: at("2026-03-01T10:00:00.000Z"),
        updated_at: at("2026-03-04T00:00:00.000Z"),
      });
      expect(notes.read(target).updated_at).toBe(at("2026-03-01T10:00:00.000Z"));
      expect(doc.checkInvariants()).toEqual([]);
    });
  });
});

describe("a clock that advances on every read", () => {
  test("is read once per Operation, batch or Undo", () => {
    const clock = settable("2026-03-01T10:00:00.000Z", { step: 1000 });
    withClock(clock, (doc, notes) => {
      expect(clock.reads()).toBe(1);
      const first = notes.apply({ type: "createRecord", values: { title: "a" } });
      expect(clock.reads()).toBe(2);
      const batch = notes.apply({
        type: "batch",
        operations: [
          { type: "createRecord", values: {} },
          {
            type: "updateRecord",
            recordId: first.result.recordId,
            expectedVersion: first.result.version,
            values: { title: "b" },
          },
          { type: "createRecord", values: { title: "c" } },
        ],
      });
      expect(clock.reads()).toBe(3);
      doc.apply({ type: "renameTable", tableId: notesIdOf(doc), label: "Memos" });
      expect(clock.reads()).toBe(4);
      doc.apply({ type: "undo", seq: batch.seq });
      expect(clock.reads()).toBe(5);
      const last = notes.apply({ type: "createRecord", values: {} });
      expect(clock.reads()).toBe(6);

      expect(timesOf(notes.read(first.result.recordId))).toEqual({
        created_at: at("2026-03-01T10:00:01.000Z"),
        updated_at: at("2026-03-01T10:00:01.000Z"),
      });
      expect(timesOf(notes.read(last.result.recordId))).toEqual({
        created_at: at("2026-03-01T10:00:05.000Z"),
        updated_at: at("2026-03-01T10:00:05.000Z"),
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("gives every Record a batch writes the batch's one time", () => {
    withClock(settable("2026-03-01T10:00:00.000Z", { step: 1000 }), (doc, notes) => {
      const old = notes.apply({ type: "createRecord", values: {} }).result;
      const batch = notes.apply({
        type: "batch",
        operations: [
          { type: "createRecord", values: {} },
          {
            type: "updateRecord",
            recordId: old.recordId,
            expectedVersion: old.version,
            values: { title: "b" },
          },
          { type: "createRecord", values: {} },
          { type: "createRecord", values: {} },
        ],
      });
      const [first, , third, fourth] = batch.result;

      expect(
        [first.recordId, old.recordId, third.recordId, fourth.recordId].map(
          (id) => notes.read(id).updated_at,
        ),
      ).toEqual(Array.from({ length: 4 }, () => at("2026-03-01T10:00:02.000Z")));
      expect(doc.checkInvariants()).toEqual([]);
    });
  });
});

describe("a clock that jumps backwards or stands still", () => {
  test("yields the last time issued, so times never decrease", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc, notes, clock) => {
      const first = notes.apply({ type: "createRecord", values: {} }).result.recordId;
      clock.set("2026-02-01T00:00:00.000Z");
      const second = notes.apply({ type: "createRecord", values: {} }).result.recordId;
      const third = notes.apply({ type: "createRecord", values: {} }).result.recordId;

      expect([first, second, third].map((id) => notes.read(id).created_at)).toEqual([
        at("2026-03-01T10:00:00.000Z"),
        at("2026-03-01T10:00:00.000Z"),
        at("2026-03-01T10:00:00.000Z"),
      ]);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("under any readings, Record times follow the Document's clock, move exactly with the Version and come back with it on undo", () => {
    const base = Date.parse("2026-03-01T00:00:00.000Z");
    const reading = fc.oneof(
      fc.integer({ min: base - 1_000_000, max: base + 1_000_000 }),
      fc.constant(base),
    );
    const step = fc.oneof(
      fc.record({ kind: fc.constant("create"), reading }),
      fc.record({ kind: fc.constant("update"), reading, pick: fc.nat() }),
      fc.record({ kind: fc.constant("batch"), reading, pick: fc.nat() }),
      fc.record({ kind: fc.constant("rename"), reading }),
      fc.record({ kind: fc.constant("undo"), reading, pick: fc.nat() }),
    );
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 25 }), (steps) => {
        withClock(settable("2026-03-01T00:00:00.000Z", { step: 1 }), (doc, notes, clock) => {
          let last = base;
          const seqs: Seq[] = [];
          const ids: RecordId[] = [];
          const seen = new Map<string, Timestamp>();
          const createdAt = new Map<RecordId, Timestamp>();
          const tableId = notesIdOf(doc);

          const live = () =>
            ids.flatMap((id) => {
              try {
                return [notes.read(id)];
              } catch {
                return [];
              }
            });
          const versionOf = (id: RecordId): Version =>
            live().find((record) => record.id === id)?.version ?? versionAt(1);

          for (const { kind, reading, ...rest } of steps) {
            const pick = "pick" in rest ? rest.pick : 0;
            const before = live();
            clock.set(reading);
            const expected = at(new Date(Math.max(reading, last)).toISOString());
            const target = ids[pick % Math.max(ids.length, 1)];
            let applied: { seq: Seq } | undefined;
            let written: RecordId[] = [];
            try {
              if (kind === "create") {
                const created = notes.apply({ type: "createRecord", values: {} });
                ids.push(created.result.recordId);
                written = [created.result.recordId];
                applied = created;
              } else if (kind === "update" && target !== undefined) {
                applied = notes.apply({
                  type: "updateRecord",
                  recordId: target,
                  expectedVersion: versionOf(target),
                  values: { title: String(reading) },
                });
                written = [target];
              } else if (kind === "batch") {
                const batch = notes.apply({
                  type: "batch",
                  operations: [
                    { type: "createRecord", values: {} },
                    ...(target === undefined
                      ? []
                      : [
                          {
                            type: "updateRecord",
                            recordId: target,
                            expectedVersion: versionOf(target),
                            values: { body: "b" },
                          } as const,
                        ]),
                  ],
                });
                const created = createRecordResult.parse(batch.result[0]).recordId;
                ids.push(created);
                written = target === undefined ? [created] : [created, target];
                applied = batch;
              } else if (kind === "rename") {
                applied = doc.apply({ type: "renameTable", tableId, label: String(reading) });
              } else if (kind === "undo" && seqs.length > 0) {
                const seq = seqs[pick % seqs.length];
                if (seq !== undefined) applied = doc.apply({ type: "undo", seq });
              }
            } catch (error) {
              const refused = [ConflictError, UnknownIdError].some((kind) => error instanceof kind);
              if (!refused) throw error;
              expect(live()).toEqual(before);
              continue;
            }
            if (applied === undefined) continue;
            seqs.push(applied.seq);
            last = Date.parse(expected);

            const after = live();
            for (const id of written) {
              expect(after.find((record) => record.id === id)?.updated_at).toBe(expected);
            }
            for (const record of after) {
              const previous = before.find(({ id }) => id === record.id);
              const key = `${record.id}:${record.version}`;
              if (previous?.version === record.version) {
                expect(timesOf(record)).toEqual(timesOf(previous));
              }
              const known = seen.get(key);
              if (known === undefined) seen.set(key, record.updated_at);
              else expect(record.updated_at).toBe(known);
              const created = createdAt.get(record.id);
              if (created === undefined) createdAt.set(record.id, record.created_at);
              else expect(record.created_at).toBe(created);
              expect(record.created_at <= record.updated_at).toBe(true);
              expect(record.updated_at <= expected).toBe(true);
            }
            expect(doc.checkInvariants()).toEqual([]);
          }
        });
      }),
      { numRuns: 60 },
    );
  });
});

describe("undo and Record times", () => {
  test("undo gives a Record back its earlier updated_at with its Version, and redo the later one", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc, notes, clock) => {
      const { recordId, version } = notes.apply({ type: "createRecord", values: {} }).result;
      clock.set("2026-03-02T10:00:00.000Z");
      const updated = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });

      clock.set("2026-03-03T10:00:00.000Z");
      const undone = doc.apply({ type: "undo", seq: updated.seq });
      expect(notes.read(recordId)).toMatchObject({
        version,
        created_at: at("2026-03-01T10:00:00.000Z"),
        updated_at: at("2026-03-01T10:00:00.000Z"),
      });

      clock.set("2026-03-04T10:00:00.000Z");
      doc.apply({ type: "undo", seq: undone.seq });
      expect(notes.read(recordId)).toMatchObject({
        version: versionAt(updated.seq),
        created_at: at("2026-03-01T10:00:00.000Z"),
        updated_at: at("2026-03-02T10:00:00.000Z"),
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("an undo that brings back a removed Record restores both of its times", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc, notes, clock) => {
      const created = notes.apply({ type: "createRecord", values: { title: "a" } });
      clock.set("2026-03-02T10:00:00.000Z");
      const removed = doc.apply({ type: "undo", seq: created.seq });
      clock.set("2026-03-03T10:00:00.000Z");

      doc.apply({ type: "undo", seq: removed.seq });

      expect(timesOf(notes.read(created.result.recordId))).toEqual({
        created_at: at("2026-03-01T10:00:00.000Z"),
        updated_at: at("2026-03-01T10:00:00.000Z"),
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("undo of deleteTable brings its Records back with their times", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc, notes, clock) => {
      const { recordId } = notes.apply({ type: "createRecord", values: {} }).result;
      const tableId = notesIdOf(doc);
      clock.set("2026-03-02T10:00:00.000Z");
      const deleted = doc.apply({ type: "deleteTable", tableId });
      doc.apply({ type: "undo", seq: deleted.seq });

      expect(notes.read(recordId).updated_at).toBe(at("2026-03-01T10:00:00.000Z"));
      expect(doc.checkInvariants()).toEqual([]);
    });
  });
});

describe("an invalid clock reading", () => {
  const invalidReading = fc.oneof(
    fc.constantFrom(
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      0.5,
      earliestReading - 1,
      latestReading + 1,
      Number.MAX_VALUE,
      { toString: 0 },
      Object.create(null),
      Symbol("now"),
    ),
    fc.double({ noNaN: true }).filter((value) => !Number.isInteger(value)),
    fc.integer({ min: latestReading + 1, max: Number.MAX_SAFE_INTEGER }),
    fc.integer({ min: Number.MIN_SAFE_INTEGER, max: earliestReading - 1 }),
    fc.anything().filter((value) => typeof value !== "number"),
  );

  test("fails every kind of Operation with a ClockError and changes nothing", () => {
    fc.assert(
      fc.property(invalidReading, validReading, (invalid, valid) => {
        withClock("2026-03-01T10:00:00.000Z", (doc, notes, clock) => {
          const created = notes.apply({ type: "createRecord", values: { title: "a" } });
          const { recordId, version } = created.result;
          const tableId = notesIdOf(doc);
          const before = { schema: doc.schema(), record: notes.read(recordId) };
          clock.break(invalid);

          const attempts = [
            () => notes.apply({ type: "createRecord", values: {} }),
            () =>
              notes.apply({
                type: "updateRecord",
                recordId,
                expectedVersion: version,
                values: { title: "b" },
              }),
            () =>
              notes.apply({ type: "batch", operations: [{ type: "createRecord", values: {} }] }),
            () => doc.apply({ type: "renameTable", tableId, label: "Memos" }),
            () => doc.apply({ type: "undo", seq: created.seq }),
          ];
          for (const attempt of attempts) {
            const error = rejectionOf(attempt);
            expect(error).toBeInstanceOf(ClockError);
            expect(error).not.toBeInstanceOf(ZodError);
            expect(error).not.toBeInstanceOf(ConflictError);
            expect({ schema: doc.schema(), record: notes.read(recordId) }).toEqual(before);
          }
          expect(doc.checkInvariants()).toEqual([]);

          clock.set(valid);
          const next = notes.apply({ type: "createRecord", values: {} });
          expect<number>(next.seq).toBe(created.seq + 1);
          expect<number>(next.result.recordId).toBe(2);
        });
      }),
    );
  });
});

describe("Record times persist", () => {
  test("times and the last time issued survive prune and reopening, even with a clock behind them", () => {
    withTempFile((path) => {
      const ahead = settable("2026-03-10T00:00:00.000Z");
      const first = openWith(path, ahead);
      const { tableId } = first.apply(notesTable).result;
      const notes = first.table(tableId);
      const { recordId, version } = notes.apply({ type: "createRecord", values: {} }).result;
      ahead.set("2026-03-11T00:00:00.000Z");
      notes.apply({ type: "updateRecord", recordId, expectedVersion: version, values: {} });
      const before = notes.read(recordId);
      first.prune({ keepLast: 0 });
      expect(notes.read(recordId)).toEqual(before);
      first.close();

      const behind = settable("2026-01-01T00:00:00.000Z");
      const reopened = openWith(path, behind);
      try {
        const table = reopened.table(tableId);
        expect(table.read(recordId)).toEqual(before);
        expect(reopened.checkInvariants()).toEqual([]);

        const later = table.apply({ type: "createRecord", values: {} }).result.recordId;
        expect(timesOf(table.read(later))).toEqual({
          created_at: at("2026-03-11T00:00:00.000Z"),
          updated_at: at("2026-03-11T00:00:00.000Z"),
        });
        expect(reopened.checkInvariants()).toEqual([]);
      } finally {
        reopened.close();
      }
    });
  });

  test("without a clock, the system clock gives valid Timestamps", () => {
    const doc = openDocument(":memory:");
    try {
      const notes = doc.table(doc.apply(notesTable).result.tableId);
      const from = Date.now();
      const { recordId } = notes.apply({ type: "createRecord", values: {} }).result;
      const to = Date.now();

      const { created_at, updated_at } = notes.read(recordId);
      expect(timestamp.parse(created_at)).toBe(updated_at);
      expect(Date.parse(created_at)).toBeGreaterThanOrEqual(from);
      expect(Date.parse(created_at)).toBeLessThanOrEqual(to);
      expect(doc.checkInvariants()).toEqual([]);
    } finally {
      doc.close();
    }
  });
});

describe("created_at and updated_at in writes and Names", () => {
  test("a write naming either is rejected and changes nothing", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc, notes) => {
      const { recordId, version } = notes.apply({ type: "createRecord", values: {} }).result;
      const before = notes.read(recordId);

      for (const time of ["created_at", "updated_at"]) {
        const forged = { [time]: "2000-01-01T00:00:00.000Z" };
        expect(
          rejectionOf(() => untyped(notes).apply({ type: "createRecord", values: forged })),
        ).toMatchObject({ name: "ZodError", issues: [{ path: ["values"] }] });
        expect(
          rejectionOf(() =>
            untyped(notes).apply({
              type: "updateRecord",
              recordId,
              expectedVersion: version,
              values: forged,
            }),
          ),
        ).toMatchObject({ name: "ZodError" });
        expect(
          rejectionOf(() => untyped(notes).apply({ type: "createRecord", values: {}, ...forged })),
        ).toMatchObject({ name: "ZodError" });
      }
      expect(notes.read(recordId)).toEqual(before);
      expect<number>(notes.apply({ type: "createRecord", values: {} }).result.recordId).toBe(
        recordId + 1,
      );
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("both are reserved Names, so no Table or Field takes them", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc) => {
      const before = doc.schema();
      for (const name of ["created_at", "updated_at"]) {
        expect(
          rejectionOf(() =>
            untyped(doc).apply({ type: "createTable", name, label: "T", fields: [] }),
          ),
        ).toMatchObject({ name: "ZodError", issues: [{ path: ["name"] }] });
        expect(
          rejectionOf(() =>
            untyped(doc).apply({
              type: "addField",
              tableId: before.tables[0]?.id,
              name,
              label: "F",
              fieldType: "text",
            }),
          ),
        ).toMatchObject({ name: "ZodError", issues: [{ path: ["name"] }] });
      }
      expect(doc.schema()).toEqual(before);
    });
  });
});

const twoRecordsAt = (doc: Document, { tableId }: CreateTableResult) => {
  const notes = doc.table(tableId);
  notes.apply({ type: "createRecord", values: { title: "a" } });
  notes.apply({ type: "createRecord", values: { title: "b" } });
};

describe("checkInvariants() detects a wrong time", () => {
  const corrupt = (corruption: string[], prune = false) =>
    corruptDocument(notesTable, corruption, (doc, created) => {
      twoRecordsAt(doc, created);
      if (prune) doc.prune({ keepLast: 0 });
    });

  test("a Record whose updated_at is not the time of the entry its Version names", () => {
    const { result, violations } = corrupt([
      `UPDATE notes SET created_at = '2000-01-01T00:00:00.000Z', updated_at = '2000-01-01T00:00:00.000Z' WHERE id = 1`,
    ]);

    expect(violations).toEqual<unknown>([
      {
        invariant: "time",
        problem: "version",
        tableId: result.tableId,
        recordId: recordId.parse(1),
        version: versionAt(2),
        expected: testTime,
        found: at("2000-01-01T00:00:00.000Z"),
      },
    ]);
  });

  test("a Record of a deleted Table, which undo can bring back, with a wrong time", () => {
    const { result, violations } = corruptDocument(
      notesTable,
      [
        `UPDATE _table_1 SET created_at = '2000-01-01T00:00:00.000Z', updated_at = '2000-01-01T00:00:00.000Z' WHERE id = 1`,
      ],
      (doc, created) => {
        twoRecordsAt(doc, created);
        doc.apply({ type: "deleteTable", tableId: created.tableId });
      },
    );

    expect(violations).toEqual<unknown>([
      {
        invariant: "time",
        problem: "version",
        tableId: result.tableId,
        recordId: recordId.parse(1),
        version: versionAt(2),
        expected: testTime,
        found: at("2000-01-01T00:00:00.000Z"),
      },
    ]);
  });

  test("a Record created after it was last updated", () => {
    const { result, violations } = corrupt(
      [`UPDATE notes SET created_at = '${testTime.replace("2026", "2027")}' WHERE id = 2`],
      true,
    );

    expect(violations).toEqual<unknown>([
      {
        invariant: "time",
        problem: "createdAfterUpdated",
        tableId: result.tableId,
        recordId: recordId.parse(2),
        createdAt: at(testTime.replace("2026", "2027")),
        updatedAt: testTime,
      },
    ]);
  });

  test("a Record updated after the Document's last time", () => {
    const { result, violations } = corrupt(
      [`UPDATE notes SET updated_at = '2999-01-01T00:00:00.000Z' WHERE id = 1`],
      true,
    );

    expect(violations).toEqual<unknown>([
      {
        invariant: "time",
        problem: "afterDocument",
        tableId: result.tableId,
        recordId: recordId.parse(1),
        updatedAt: at("2999-01-01T00:00:00.000Z"),
        lastTime: testTime,
      },
    ]);
  });

  test("an entry whose time is before the entry it follows", () => {
    const { violations } = corrupt([
      `UPDATE _journal SET at = '2999-01-01T00:00:00.000Z' WHERE seq = 1`,
    ]);

    expect(violations).toEqual<unknown>([
      {
        invariant: "time",
        problem: "entry",
        seq: 2,
        at: testTime,
        previous: at("2999-01-01T00:00:00.000Z"),
      },
    ]);
  });

  test("a Document whose last time is below its last entry's", () => {
    const { violations } = corrupt([`UPDATE _document SET at = '2000-01-01T00:00:00.000Z'`]);

    expect(violations).toEqual<unknown>([
      ...[1, 2].map((id) => ({
        invariant: "time",
        problem: "afterDocument",
        tableId: 1,
        recordId: id,
        updatedAt: testTime,
        lastTime: at("2000-01-01T00:00:00.000Z"),
      })),
      {
        invariant: "time",
        problem: "document",
        expected: testTime,
        found: at("2000-01-01T00:00:00.000Z"),
      },
    ]);
  });

  test("a time older than every kept entry is no violation, and pruning lowers no time", () => {
    withClock("2026-03-01T10:00:00.000Z", (doc, notes, clock) => {
      const first = notes.apply({ type: "createRecord", values: {} }).result;
      clock.set("2026-03-02T10:00:00.000Z");
      const second = notes.apply({ type: "createRecord", values: {} }).result;
      clock.set("2026-03-03T10:00:00.000Z");
      notes.apply({
        type: "updateRecord",
        recordId: first.recordId,
        expectedVersion: first.version,
        values: { title: "b" },
      });

      doc.prune({ keepLast: 0 });
      clock.set("2026-01-01T00:00:00.000Z");
      const third = notes.apply({ type: "createRecord", values: {} }).result;

      expect([first, second, third].map(({ recordId }) => timesOf(notes.read(recordId)))).toEqual([
        { created_at: at("2026-03-01T10:00:00.000Z"), updated_at: at("2026-03-03T10:00:00.000Z") },
        { created_at: at("2026-03-02T10:00:00.000Z"), updated_at: at("2026-03-02T10:00:00.000Z") },
        { created_at: at("2026-03-03T10:00:00.000Z"), updated_at: at("2026-03-03T10:00:00.000Z") },
      ]);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });
});
