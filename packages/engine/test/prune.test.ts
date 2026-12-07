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
  test("keeps the latest entries: a dropped one can no longer be undone, a kept one can", async () => {
    await withNotes(async (notes, doc) => {
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;
      const dropped = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const kept = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(dropped.seq),
        values: { body: "c" },
      });

      await doc.prune({ keepLast: 1 });

      expect(await rejectionOf(() => doc.apply({ type: "undo", seq: dropped.seq }))).toMatchObject({
        kind: "seq",
        id: dropped.seq,
      });
      await doc.apply({ type: "undo", seq: kept.seq });
      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(dropped.seq),
        ...stamped,
        title: "b",
        body: null,
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("with keepLast 0 drops every entry, and seq keeps growing", async () => {
    await withNotes(async (notes, doc) => {
      const created = await notes.apply({ type: "createRecord", values: {} });

      await doc.prune({ keepLast: 0 });

      expect(await rejectionOf(() => doc.apply({ type: "undo", seq: created.seq }))).toBeInstanceOf(
        UnknownIdError,
      );
      expect<number>((await notes.apply({ type: "createRecord", values: {} })).seq).toBe(
        created.seq + 1,
      );
    });
  });

  test("removes for good the Tables and Fields a dropped entry soft-deleted, and keeps the others", async () => {
    await withNotes(async (_, doc) => {
      const [table] = (await doc.schema()).tables;
      const [title, body] = table?.fields ?? [];
      if (table === undefined || title === undefined || body === undefined) {
        throw new Error("notes is described");
      }
      const tasks = await doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [],
      });
      const added = await doc.apply({
        type: "addField",
        tableId: table.id,
        name: "due",
        label: "Due",
        fieldType: "date",
      });
      await doc.apply({ type: "undo", seq: tasks.seq });
      await doc.apply({ type: "undo", seq: added.seq });
      await doc.apply({ type: "deleteField", fieldId: title.id });
      const kept = await doc.apply({ type: "deleteField", fieldId: body.id });
      const before = await doc.schema();

      await doc.prune({ keepLast: 1 });

      expect(await doc.schema()).toEqual(before);
      expect(await doc.checkInvariants()).toEqual([]);
      await doc.apply({ type: "undo", seq: kept.seq });
      expect((await doc.schema()).tables[0]?.fields).toEqual([body]);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("removes a soft-deleted Field of a soft-deleted Table, and then the Table", async () => {
    await withNotes(async (_, doc) => {
      const [table] = (await doc.schema()).tables;
      const title = table?.fields[0];
      if (table === undefined || title === undefined) throw new Error("notes is described");
      await doc.apply({ type: "deleteField", fieldId: title.id });
      await doc.apply({ type: "deleteTable", tableId: table.id });

      await doc.prune({ keepLast: 1 });
      expect(await doc.checkInvariants()).toEqual([]);

      await doc.prune({ keepLast: 0 });
      expect(await doc.checkInvariants()).toEqual([]);
      expect((await doc.schema()).tables).toEqual([]);
    });
  });

  test("rejects a keepLast that is not a whole number of at least 0", async () => {
    await withNotes(async (_, doc) => {
      for (const keepLast of [-1, 1.5, "1", undefined]) {
        expect(await rejectionOf(() => untypedPrune(doc).prune({ keepLast }))).toBeInstanceOf(
          ZodError,
        );
      }
    });
  });
});

describe("checkInvariants() detects a soft delete the Journal no longer holds", () => {
  test("a soft-deleted Table whose deletion was pruned without removing it", async () => {
    const { result, violations } = await corruptDocument(
      notesTable,
      [`DELETE FROM _journal`],
      (doc, { tableId }) => doc.apply({ type: "deleteTable", tableId }),
    );

    expect(violations).toEqual<unknown>([
      { invariant: "softDelete", tableId: result.tableId, fieldId: null, seq: 2 },
    ]);
  });

  test("a soft-deleted Field whose deletion was pruned without removing it", async () => {
    const { result, violations } = await corruptDocument(
      notesTable,
      [`DELETE FROM _journal`],
      async (doc, { fieldIds: [title] }) => {
        if (title !== undefined) await doc.apply({ type: "deleteField", fieldId: title });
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
