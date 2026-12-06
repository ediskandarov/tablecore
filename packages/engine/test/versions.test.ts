import { describe, expect, test } from "bun:test";

import { ConflictError, type Document } from "@tablecore/engine";
import { type CreateTableResult, recordId, seq } from "@tablecore/schema";
import fc from "fast-check";

import { corruptDocument, notesTable, rejectionOf, untyped, withNotes } from "./support.ts";

describe("Record Versions", () => {
  test("a created Record's Version is the seq of its createRecord", () => {
    withNotes((notes) => {
      const created = notes.apply({ type: "createRecord", values: { title: "a" } });

      expect(created.result.version).toBe(created.seq);
      expect(notes.read(created.result.recordId)).toEqual({
        id: created.result.recordId,
        version: created.seq,
        title: "a",
        body: null,
      });
    });
  });

  test("updateRecord states the Version it was based on and returns the new one", () => {
    withNotes((notes) => {
      const created = notes.apply({ type: "createRecord", values: { title: "a" } });
      const { recordId, version } = created.result;

      const updated = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { body: "b" },
      });

      expect(updated.result).toEqual({ version: updated.seq });
      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version: updated.seq,
        title: "a",
        body: "b",
      });
    });
  });

  test("a stale expectedVersion is refused with a Conflict carrying the current Version, and changes nothing", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 20 }).filter((stale) => stale !== 3),
        (stale) => {
          withNotes((notes, doc) => {
            const { recordId } = notes.apply({
              type: "createRecord",
              values: { title: "a" },
            }).result;
            const current = notes.apply({
              type: "updateRecord",
              recordId,
              expectedVersion: seq.parse(2),
              values: { title: "b" },
            });
            expect(current.seq).toBe(seq.parse(3));
            const before = notes.read(recordId);

            const error = rejectionOf(() =>
              notes.apply({
                type: "updateRecord",
                recordId,
                expectedVersion: seq.parse(stale),
                values: { title: "lost" },
              }),
            );

            expect(error).toBeInstanceOf(ConflictError);
            expect(error).toMatchObject({
              conflict: { reason: "version", recordId, version: current.seq },
              path: [],
            });
            expect(notes.read(recordId)).toEqual(before);
            expect(notes.apply({ type: "createRecord", values: {} }).seq).toBe(seq.parse(4));
            expect(doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("updateRecord without an expectedVersion is refused by Zod", () => {
    withNotes((notes) => {
      const { recordId } = notes.apply({ type: "createRecord", values: {} }).result;

      expect(
        rejectionOf(() => untyped(notes).apply({ type: "updateRecord", recordId, values: {} })),
      ).toMatchObject({ name: "ZodError", issues: [{ path: ["expectedVersion"] }] });
    });
  });

  test("two updates of one Record in a batch both state the Version before the batch", () => {
    withNotes((notes, doc) => {
      const { recordId, version } = notes.apply({ type: "createRecord", values: {} }).result;

      const batch = notes.apply({
        type: "batch",
        operations: [
          { type: "updateRecord", recordId, expectedVersion: version, values: { title: "a" } },
          { type: "updateRecord", recordId, expectedVersion: version, values: { body: "b" } },
        ],
      });

      expect(batch.result).toEqual([{ version: batch.seq }, { version: batch.seq }]);
      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version: batch.seq,
        title: "a",
        body: "b",
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("a batch stating a Version the batch produced is refused at that Operation", () => {
    withNotes((notes) => {
      const { recordId, version } = notes.apply({ type: "createRecord", values: {} }).result;
      const next = seq.parse(version + 1);

      const error = rejectionOf(() =>
        notes.apply({
          type: "batch",
          operations: [
            { type: "updateRecord", recordId, expectedVersion: version, values: { title: "a" } },
            { type: "updateRecord", recordId, expectedVersion: next, values: { body: "b" } },
          ],
        }),
      );

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: { reason: "version", recordId, version },
        path: ["operations", 1],
      });
      expect(notes.read(recordId)).toEqual({ id: recordId, version, title: null, body: null });
    });
  });

  test("undo gives a Record back its earlier Version, and redo the entry's", () => {
    withNotes((notes, doc) => {
      const created = notes.apply({ type: "createRecord", values: { title: "a" } });
      const { recordId } = created.result;
      const updated = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: created.result.version,
        values: { title: "b" },
      });

      const undone = doc.apply({ type: "undo", seq: updated.seq });
      expect(notes.read(recordId)).toMatchObject({ version: created.seq, title: "a" });

      doc.apply({ type: "undo", seq: undone.seq });
      expect(notes.read(recordId)).toMatchObject({ version: updated.seq, title: "b" });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("an updateRecord that writes no Value still changes the Record, so undo of its createRecord conflicts", () => {
    withNotes((notes, doc) => {
      const created = notes.apply({ type: "createRecord", values: {} });
      const { recordId, version } = created.result;
      const updated = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: {},
      });

      expect(notes.read(recordId).version).toBe(updated.seq);
      expect(rejectionOf(() => doc.apply({ type: "undo", seq: created.seq }))).toMatchObject({
        conflict: { reason: "undo", seq: updated.seq },
      });
    });
  });

  test("undo and redo of createRecord give the Record back its Version", () => {
    withNotes((notes, doc) => {
      const created = notes.apply({ type: "createRecord", values: { title: "a" } });
      const undone = doc.apply({ type: "undo", seq: created.seq });
      doc.apply({ type: "undo", seq: undone.seq });

      expect(notes.read(created.result.recordId)).toMatchObject({ version: created.seq });
    });
  });

  test("undo of a batch that updated one Record twice gives back the Version before the batch", () => {
    withNotes((notes, doc) => {
      const { recordId, version } = notes.apply({ type: "createRecord", values: {} }).result;
      const batch = notes.apply({
        type: "batch",
        operations: [
          { type: "updateRecord", recordId, expectedVersion: version, values: { title: "a" } },
          { type: "updateRecord", recordId, expectedVersion: version, values: { title: "b" } },
        ],
      });

      const undone = doc.apply({ type: "undo", seq: batch.seq });
      expect(notes.read(recordId)).toEqual({ id: recordId, version, title: null, body: null });

      doc.apply({ type: "undo", seq: undone.seq });
      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version: batch.seq,
        title: "b",
        body: null,
      });
    });
  });
});

const twoRecords = (doc: Document, { tableId }: CreateTableResult) => {
  const notes = doc.table(tableId);
  notes.apply({ type: "createRecord", values: { title: "a" } });
  notes.apply({ type: "createRecord", values: { title: "b" } });
};

describe("checkInvariants() detects a wrong Version", () => {
  test.each([
    ["the seq of a schema entry", 1],
    ["the seq of an entry that changed another Record", 3],
    ["a seq past the Journal", 999],
  ])("a Record whose Version is %s", (_, wrong) => {
    const { result, violations } = corruptDocument(
      notesTable,
      [`UPDATE notes SET version = ${wrong} WHERE id = 1`],
      twoRecords,
    );

    expect(violations).toEqual<unknown>([
      {
        invariant: "version",
        tableId: result.tableId,
        recordId: recordId.parse(1),
        version: wrong,
      },
    ]);
  });

  test("a Version older than every entry kept after pruning is no violation", () => {
    const { violations } = corruptDocument(notesTable, [], (doc, created) => {
      twoRecords(doc, created);
      doc.prune({ keepLast: 1 });
    });

    expect(violations).toEqual([]);
  });

  test("after pruning, a Version naming a kept entry that changed another Record is reported", () => {
    const { violations } = corruptDocument(
      notesTable,
      [`UPDATE notes SET version = 2 WHERE id = 2`],
      (doc, created) => {
        twoRecords(doc, created);
        doc.prune({ keepLast: 2 });
      },
    );

    expect(violations).toMatchObject([{ invariant: "version", version: 2 }]);
  });
});
