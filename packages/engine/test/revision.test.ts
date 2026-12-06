import { describe, expect, test } from "bun:test";

import { ConflictError, type Document, openDocument } from "@tablecore/engine";
import { type CreateTableResult, revision } from "@tablecore/schema";

import {
  corruptDocument,
  notesTable,
  rejectionOf,
  stamped,
  testClock,
  withNotes,
} from "./support.ts";

const corruptWith =
  (setup: (doc: Document, result: CreateTableResult<typeof notesTable.fields>) => void) =>
  (...corruption: string[]) =>
    corruptDocument(notesTable, corruption, setup).violations;

describe("the Revision", () => {
  test("a new Document is at Revision 0, and each schema Operation adds 1", () => {
    const doc = openDocument(":memory:", { clock: testClock });
    try {
      expect(doc.schema().revision).toBe(revision.parse(0));
      const created = doc.apply(notesTable);
      expect(created.revision).toBe(revision.parse(1));
      const renamed = doc.apply({
        type: "renameTable",
        tableId: created.result.tableId,
        label: "N",
      });
      expect(renamed.revision).toBe(revision.parse(2));
      expect(doc.schema().revision).toBe(revision.parse(2));
    } finally {
      doc.close();
    }
  });

  test("Record Operations leave it alone", () => {
    withNotes((notes, doc) => {
      const { result } = notes.apply({ type: "createRecord", values: { title: "a" } });
      notes.apply({
        type: "updateRecord",
        recordId: result.recordId,
        expectedVersion: result.version,
        values: { title: "b" },
      });
      expect(doc.schema().revision).toBe(revision.parse(1));
    });
  });

  test("a schema batch adds 1 as a whole, a Record batch nothing", () => {
    withNotes((notes, doc) => {
      const [notesSchema] = doc.schema().tables;
      if (notesSchema === undefined) throw new Error("notes exists");
      const batch = doc.apply({
        type: "batch",
        operations: [
          { type: "renameTable", tableId: notesSchema.id, label: "Memos" },
          {
            type: "addField",
            tableId: notesSchema.id,
            name: "due",
            label: "Due",
            fieldType: "date",
          },
          { type: "renameTable", tableId: notesSchema.id, name: "memos" },
        ],
      });
      expect(batch.revision).toBe(revision.parse(2));
      notes.apply({
        type: "batch",
        operations: [
          { type: "createRecord", values: {} },
          { type: "createRecord", values: {} },
        ],
      });
      expect(doc.schema().revision).toBe(revision.parse(2));
    });
  });

  test("undo and redo of a schema Operation add 1 each; of a Record Operation nothing", () => {
    withNotes((notes, doc) => {
      const [notesSchema] = doc.schema().tables;
      if (notesSchema === undefined) throw new Error("notes exists");
      const renamed = doc.apply({ type: "renameTable", tableId: notesSchema.id, label: "Memos" });
      const undone = doc.apply({ type: "undo", seq: renamed.seq });
      expect(undone.revision).toBe(revision.parse(3));
      const redone = doc.apply({ type: "undo", seq: undone.seq });
      expect(redone.revision).toBe(revision.parse(4));

      const created = notes.apply({ type: "createRecord", values: {} });
      const recordUndone = doc.apply({ type: "undo", seq: created.seq });
      expect(recordUndone.revision).toBe(revision.parse(4));
      expect(doc.apply({ type: "undo", seq: recordUndone.seq }).revision).toBe(revision.parse(4));
    });
  });
});

describe("expectedRevision", () => {
  test("the current Revision lets a schema or Record Operation through", () => {
    withNotes((notes, doc) => {
      const expectedRevision = doc.schema().revision;
      const [notesSchema] = doc.schema().tables;
      if (notesSchema === undefined) throw new Error("notes exists");
      const added = doc.apply(
        { type: "addField", tableId: notesSchema.id, name: "due", label: "Due", fieldType: "date" },
        { expectedRevision },
      );
      expect(added.revision).toBe(revision.parse(2));
      notes.apply(
        { type: "createRecord", values: { title: "a" } },
        { expectedRevision: added.revision },
      );
    });
  });

  test("a stale Revision refuses a schema Operation with the current Revision and changes nothing", () => {
    withNotes((notes, doc) => {
      const stale = doc.schema().revision;
      const [notesSchema] = doc.schema().tables;
      if (notesSchema === undefined) throw new Error("notes exists");
      doc.apply({ type: "renameTable", tableId: notesSchema.id, label: "Memos" });
      const before = doc.schema();

      const error = rejectionOf(() =>
        doc.apply({ type: "deleteTable", tableId: notesSchema.id }, { expectedRevision: stale }),
      );

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({ conflict: { reason: "revision", revision: 2 } });
      expect(doc.schema()).toEqual(before);
      const { seq } = notes.apply({ type: "createRecord", values: {} });
      expect<number>(seq).toBe(3);
    });
  });

  test("a stale Revision refuses a Record Operation and changes nothing", () => {
    withNotes((notes, doc) => {
      const { result } = notes.apply({ type: "createRecord", values: { title: "a" } });
      const ahead = revision.parse(doc.schema().revision + 1);

      const error = rejectionOf(() =>
        notes.apply(
          {
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { title: "b" },
          },
          { expectedRevision: ahead },
        ),
      );

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({ conflict: { reason: "revision", revision: 1 } });
      expect(notes.read(result.recordId)).toMatchObject({ title: "a" });
    });
  });

  test("a stale Revision refuses an undo", () => {
    withNotes((notes, doc) => {
      const { seq, result } = notes.apply({ type: "createRecord", values: { title: "a" } });

      const error = rejectionOf(() =>
        doc.apply({ type: "undo", seq }, { expectedRevision: revision.parse(0) }),
      );

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({ conflict: { reason: "revision", revision: 1 } });
      expect(notes.read(result.recordId)).toEqual({
        id: result.recordId,
        version: result.version,
        ...stamped,
        title: "a",
        body: null,
      });
    });
  });
});

describe("checkInvariants() detects a broken seq order or a wrong Revision", () => {
  const withRecordAndUndo = corruptWith((doc, { tableId }) => {
    const notes = doc.table(tableId);
    const { seq } = notes.apply({ type: "createRecord", values: { title: "a" } });
    doc.apply({ type: "undo", seq });
  });

  test("an undo that comes before the entry it undoes", () => {
    expect(
      withRecordAndUndo(
        `UPDATE _journal SET seq = 100 WHERE seq = 2`,
        `UPDATE _journal SET seq = 2 WHERE seq = 3`,
        `UPDATE _journal SET seq = 3 WHERE seq = 100`,
      ),
    ).toEqual<unknown>([{ invariant: "seq", problem: "undoesLater", seq: 2 }]);
  });

  test("a seq counter behind the Journal, which would hand out a seq again", () => {
    expect(
      withRecordAndUndo(`UPDATE sqlite_sequence SET seq = 1 WHERE name = '_journal'`),
    ).toEqual<unknown>([
      { invariant: "seq", problem: "counterBehind", seq: 2 },
      { invariant: "seq", problem: "counterBehind", seq: 3 },
    ]);
  });

  test("an entry whose Revision does not follow the one before it", () => {
    expect(withRecordAndUndo(`UPDATE _journal SET revision = 5 WHERE seq = 2`)).toEqual<unknown>([
      { invariant: "revision", problem: "entry", seq: 2, expected: 1, found: 5 },
      { invariant: "revision", problem: "entry", seq: 3, expected: 5, found: 1 },
    ]);
  });

  test("a schema entry that did not add 1", () => {
    expect(withRecordAndUndo(`UPDATE _journal SET revision = 0 WHERE seq = 1`)).toEqual<unknown>([
      { invariant: "revision", problem: "entry", seq: 1, expected: 1, found: 0 },
      { invariant: "revision", problem: "entry", seq: 2, expected: 0, found: 1 },
    ]);
  });

  test("a Document Revision other than the last entry's", () => {
    expect(withRecordAndUndo(`UPDATE _document SET revision = 7`)).toEqual<unknown>([
      { invariant: "revision", problem: "document", expected: 1, found: 7 },
    ]);
  });

  test("after pruning, the first kept entry is no violation", () => {
    expect(
      corruptWith((doc, { tableId }) => {
        doc.apply({ type: "renameTable", tableId, label: "Memos" });
        doc.table(tableId).apply({ type: "createRecord", values: {} });
        doc.prune({ keepLast: 1 });
      })(),
    ).toEqual([]);
  });
});
