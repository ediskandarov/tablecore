import { describe, expect, test } from "bun:test";

import { UnknownIdError } from "@tablecore/engine";
import { ZodError } from "zod";

import {
  corruptDocument,
  notesTable,
  rejectionOf,
  stamped,
  untypedPrune,
  versionAt,
  withNotes,
} from "./support.ts";

describe("prune", () => {
  test("keeps the latest entries: a dropped one can no longer be undone, a kept one can", () => {
    withNotes((notes, doc) => {
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;
      const dropped = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const kept = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(dropped.seq),
        values: { body: "c" },
      });

      doc.prune({ keepLast: 1 });

      expect(rejectionOf(() => doc.apply({ type: "undo", seq: dropped.seq }))).toMatchObject({
        kind: "seq",
        id: dropped.seq,
      });
      doc.apply({ type: "undo", seq: kept.seq });
      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(dropped.seq),
        ...stamped,
        title: "b",
        body: null,
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("with keepLast 0 drops every entry, and seq keeps growing", () => {
    withNotes((notes, doc) => {
      const created = notes.apply({ type: "createRecord", values: {} });

      doc.prune({ keepLast: 0 });

      expect(rejectionOf(() => doc.apply({ type: "undo", seq: created.seq }))).toBeInstanceOf(
        UnknownIdError,
      );
      expect<number>(notes.apply({ type: "createRecord", values: {} }).seq).toBe(created.seq + 1);
    });
  });

  test("removes for good the Tables and Fields a dropped entry soft-deleted, and keeps the others", () => {
    withNotes((_, doc) => {
      const [table] = doc.schema().tables;
      const [title, body] = table?.fields ?? [];
      if (table === undefined || title === undefined || body === undefined) {
        throw new Error("notes is described");
      }
      const tasks = doc.apply({ type: "createTable", name: "tasks", label: "Tasks", fields: [] });
      const added = doc.apply({
        type: "addField",
        tableId: table.id,
        name: "due",
        label: "Due",
        fieldType: "date",
      });
      doc.apply({ type: "undo", seq: tasks.seq });
      doc.apply({ type: "undo", seq: added.seq });
      doc.apply({ type: "deleteField", fieldId: title.id });
      const kept = doc.apply({ type: "deleteField", fieldId: body.id });
      const before = doc.schema();

      doc.prune({ keepLast: 1 });

      expect(doc.schema()).toEqual(before);
      expect(doc.checkInvariants()).toEqual([]);
      doc.apply({ type: "undo", seq: kept.seq });
      expect(doc.schema().tables[0]?.fields).toEqual([body]);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("removes a soft-deleted Field of a soft-deleted Table, and then the Table", () => {
    withNotes((_, doc) => {
      const [table] = doc.schema().tables;
      const title = table?.fields[0];
      if (table === undefined || title === undefined) throw new Error("notes is described");
      doc.apply({ type: "deleteField", fieldId: title.id });
      doc.apply({ type: "deleteTable", tableId: table.id });

      doc.prune({ keepLast: 1 });
      expect(doc.checkInvariants()).toEqual([]);

      doc.prune({ keepLast: 0 });
      expect(doc.checkInvariants()).toEqual([]);
      expect(doc.schema().tables).toEqual([]);
    });
  });

  test("rejects a keepLast that is not a whole number of at least 0", () => {
    withNotes((_, doc) => {
      for (const keepLast of [-1, 1.5, "1", undefined]) {
        expect(rejectionOf(() => untypedPrune(doc).prune({ keepLast }))).toBeInstanceOf(ZodError);
      }
    });
  });
});

describe("checkInvariants() detects a soft delete the Journal no longer holds", () => {
  test("a soft-deleted Table whose deletion was pruned without removing it", () => {
    const { result, violations } = corruptDocument(
      notesTable,
      [`DELETE FROM _journal`],
      (doc, { tableId }) => doc.apply({ type: "deleteTable", tableId }),
    );

    expect(violations).toEqual<unknown>([
      { invariant: "softDelete", tableId: result.tableId, fieldId: null, seq: 2 },
    ]);
  });

  test("a soft-deleted Field whose deletion was pruned without removing it", () => {
    const { result, violations } = corruptDocument(
      notesTable,
      [`DELETE FROM _journal`],
      (doc, { fieldIds: [title] }) => {
        if (title !== undefined) doc.apply({ type: "deleteField", fieldId: title });
      },
    );

    expect(violations).toEqual<unknown>([
      {
        invariant: "softDelete",
        tableId: result.tableId,
        fieldId: result.fieldIds[0],
        seq: 2,
      },
    ]);
  });
});
