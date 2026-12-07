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
  (
    setup: (
      doc: Document,
      result: CreateTableResult<typeof notesTable.fields>,
    ) => Promise<void> | void,
  ) =>
  async (...corruption: string[]) =>
    (await corruptDocument(notesTable, corruption, setup)).violations;

describe("the Revision", () => {
  test("a new Document is at Revision 0, and each schema Operation adds 1", async () => {
    const doc = await openDocument(":memory:", { clock: testClock });
    try {
      expect((await doc.schema()).revision).toBe(revision.parse(0));
      const created = await doc.apply(notesTable);
      expect(created.revision).toBe(revision.parse(1));
      const renamed = await doc.apply({
        type: "renameTable",
        tableId: created.result.tableId,
        label: "N",
      });
      expect(renamed.revision).toBe(revision.parse(2));
      expect((await doc.schema()).revision).toBe(revision.parse(2));
    } finally {
      await doc.close();
    }
  });

  test("Record Operations leave it alone", async () => {
    await withNotes(async (notes, doc) => {
      const { result } = await notes.apply({ type: "createRecord", values: { title: "a" } });
      await notes.apply({
        type: "updateRecord",
        recordId: result.recordId,
        expectedVersion: result.version,
        values: { title: "b" },
      });
      expect((await doc.schema()).revision).toBe(revision.parse(1));
    });
  });

  test("a schema batch adds 1 as a whole, a Record batch nothing", async () => {
    await withNotes(async (notes, doc) => {
      const [notesSchema] = (await doc.schema()).tables;
      if (notesSchema === undefined) throw new Error("notes exists");
      const batch = await doc.apply({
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
      await notes.apply({
        type: "batch",
        operations: [
          { type: "createRecord", values: {} },
          { type: "createRecord", values: {} },
        ],
      });
      expect((await doc.schema()).revision).toBe(revision.parse(2));
    });
  });

  test("undo and redo of a schema Operation add 1 each; of a Record Operation nothing", async () => {
    await withNotes(async (notes, doc) => {
      const [notesSchema] = (await doc.schema()).tables;
      if (notesSchema === undefined) throw new Error("notes exists");
      const renamed = await doc.apply({
        type: "renameTable",
        tableId: notesSchema.id,
        label: "Memos",
      });
      const undone = await doc.apply({ type: "undo", seq: renamed.seq });
      expect(undone.revision).toBe(revision.parse(3));
      const redone = await doc.apply({ type: "undo", seq: undone.seq });
      expect(redone.revision).toBe(revision.parse(4));

      const created = await notes.apply({ type: "createRecord", values: {} });
      const recordUndone = await doc.apply({ type: "undo", seq: created.seq });
      expect(recordUndone.revision).toBe(revision.parse(4));
      expect((await doc.apply({ type: "undo", seq: recordUndone.seq })).revision).toBe(
        revision.parse(4),
      );
    });
  });
});

describe("expectedRevision", () => {
  test("the current Revision lets a schema or Record Operation through", async () => {
    await withNotes(async (notes, doc) => {
      const expectedRevision = (await doc.schema()).revision;
      const [notesSchema] = (await doc.schema()).tables;
      if (notesSchema === undefined) throw new Error("notes exists");
      const added = await doc.apply(
        { type: "addField", tableId: notesSchema.id, name: "due", label: "Due", fieldType: "date" },
        { expectedRevision },
      );
      expect(added.revision).toBe(revision.parse(2));
      await notes.apply(
        { type: "createRecord", values: { title: "a" } },
        { expectedRevision: added.revision },
      );
    });
  });

  test("a stale Revision refuses a schema Operation with the current Revision and changes nothing", async () => {
    await withNotes(async (notes, doc) => {
      const stale = (await doc.schema()).revision;
      const [notesSchema] = (await doc.schema()).tables;
      if (notesSchema === undefined) throw new Error("notes exists");
      await doc.apply({ type: "renameTable", tableId: notesSchema.id, label: "Memos" });
      const before = await doc.schema();

      const error = await rejectionOf(() =>
        doc.apply({ type: "deleteTable", tableId: notesSchema.id }, { expectedRevision: stale }),
      );

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({ conflict: { reason: "revision", revision: 2 } });
      expect(await doc.schema()).toEqual(before);
      const { seq } = await notes.apply({ type: "createRecord", values: {} });
      expect<number>(seq).toBe(3);
    });
  });

  test("a stale Revision refuses a Record Operation and changes nothing", async () => {
    await withNotes(async (notes, doc) => {
      const { result } = await notes.apply({ type: "createRecord", values: { title: "a" } });
      const ahead = revision.parse((await doc.schema()).revision + 1);

      const error = await rejectionOf(() =>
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
      expect(await notes.read(result.recordId)).toMatchObject({ title: "a" });
    });
  });

  test("a stale Revision refuses an undo", async () => {
    await withNotes(async (notes, doc) => {
      const { seq, result } = await notes.apply({ type: "createRecord", values: { title: "a" } });

      const error = await rejectionOf(() =>
        doc.apply({ type: "undo", seq }, { expectedRevision: revision.parse(0) }),
      );

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({ conflict: { reason: "revision", revision: 1 } });
      expect(await notes.read(result.recordId)).toEqual({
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
  const withRecordAndUndo = corruptWith(async (doc, { tableId }) => {
    const notes = await doc.table(tableId);
    const { seq } = await notes.apply({ type: "createRecord", values: { title: "a" } });
    await doc.apply({ type: "undo", seq });
  });

  test("an undo that comes before the entry it undoes", async () => {
    expect(
      await withRecordAndUndo(
        `UPDATE _journal SET seq = 100 WHERE seq = 2`,
        `UPDATE _journal SET seq = 2 WHERE seq = 3`,
        `UPDATE _journal SET seq = 3 WHERE seq = 100`,
      ),
    ).toEqual<unknown>([{ invariant: "seq", problem: "undoesLater", seq: 2 }]);
  });

  test("a seq counter behind the Journal, which would hand out a seq again", async () => {
    expect(
      await withRecordAndUndo(`UPDATE sqlite_sequence SET seq = 1 WHERE name = '_journal'`),
    ).toEqual<unknown>([
      { invariant: "seq", problem: "counterBehind", seq: 2 },
      { invariant: "seq", problem: "counterBehind", seq: 3 },
    ]);
  });

  test("an entry whose Revision does not follow the one before it", async () => {
    expect(
      await withRecordAndUndo(`UPDATE _journal SET revision = 5 WHERE seq = 2`),
    ).toEqual<unknown>([
      { invariant: "revision", problem: "entry", seq: 2, expected: 1, found: 5 },
      { invariant: "revision", problem: "entry", seq: 3, expected: 5, found: 1 },
    ]);
  });

  test("a schema entry that did not add 1", async () => {
    expect(
      await withRecordAndUndo(`UPDATE _journal SET revision = 0 WHERE seq = 1`),
    ).toEqual<unknown>([
      { invariant: "revision", problem: "entry", seq: 1, expected: 1, found: 0 },
      { invariant: "revision", problem: "entry", seq: 2, expected: 0, found: 1 },
    ]);
  });

  test("a Document Revision other than the last entry's", async () => {
    expect(await withRecordAndUndo(`UPDATE _document SET revision = 7`)).toEqual<unknown>([
      { invariant: "revision", problem: "document", expected: 1, found: 7 },
    ]);
  });

  test("after pruning, the first kept entry is no violation", async () => {
    expect(
      await corruptWith(async (doc, { tableId }) => {
        await doc.apply({ type: "renameTable", tableId, label: "Memos" });
        await (await doc.table(tableId)).apply({ type: "createRecord", values: {} });
        await doc.prune({ keepLast: 1 });
      })(),
    ).toEqual([]);
  });
});
