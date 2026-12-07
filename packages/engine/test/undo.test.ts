import { describe, expect, test } from "bun:test";

import { ConflictError, UnknownIdError } from "@tablecore/engine";
import { revision, type Seq, seq } from "@tablecore/schema";
import { ZodError } from "zod";

import { rejectionOf, stamped, untyped, versionAt, withNotes } from "./support.ts";

describe("Journal", () => {
  test("every apply, on the schema or on Records, returns the next seq", async () => {
    await withNotes(async (notes, doc) => {
      const [table] = (await doc.schema()).tables;
      if (table === undefined) throw new Error("notes is described");

      const created = await notes.apply({ type: "createRecord", values: { title: "a" } });
      const renamed = await doc.apply({ type: "renameTable", tableId: table.id, label: "Memos" });
      const batch = await notes.apply({
        type: "batch",
        operations: [
          { type: "createRecord", values: {} },
          {
            type: "updateRecord",
            recordId: created.result.recordId,
            expectedVersion: created.result.version,
            values: { body: "b" },
          },
        ],
      });

      expect<number[]>([created.seq, renamed.seq, batch.seq]).toEqual([2, 3, 4]);
    });
  });
});

describe("undo of updateRecord", () => {
  test("restores the old Values of the changed Fields and the Record's earlier Version", async () => {
    await withNotes(async (notes, doc) => {
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a", body: "b" },
        })
      ).result;
      const { seq: updated } = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "changed" },
      });

      const undone = await doc.apply({ type: "undo", seq: updated });

      expect(undone).toEqual({
        seq: seq.parse(updated + 1),
        revision: revision.parse(1),
        result: {},
      });
      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: "b",
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("is refused with a Conflict when a later entry changed the same Field of the Record", async () => {
    await withNotes(async (notes, doc) => {
      const [table] = (await doc.schema()).tables;
      if (table === undefined) throw new Error("notes is described");
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;
      const { seq: first } = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const { seq: second } = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(first),
        values: { title: "c" },
      });

      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: first }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: second,
          touched: [{ kind: "record", tableId: table.id, recordId }],
        },
      });
      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(second),
        ...stamped,
        title: "c",
        body: null,
      });
    });
  });

  test("is refused with a Conflict when a later entry changed another Field of the Record", async () => {
    await withNotes(async (notes, doc) => {
      const [table] = (await doc.schema()).tables;
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;
      const { seq: first } = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const { seq: second } = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(first),
        values: { body: "c" },
      });

      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: first }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: second,
          touched: [{ kind: "record", tableId: table?.id, recordId }],
        },
      });
      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(second),
        ...stamped,
        title: "b",
        body: "c",
      });
    });
  });

  test("of a seq that is not in the Journal is an UnknownIdError", async () => {
    await withNotes(async (_, doc) => {
      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: seq.parse(99) }));

      expect(error).toBeInstanceOf(UnknownIdError);
      expect(error).toMatchObject({ kind: "seq", id: 99 });
    });
  });
});

describe("undo of createRecord", () => {
  test("deletes the Record, and redo inserts it again with the same id and Values", async () => {
    await withNotes(async (notes, doc) => {
      const created = await notes.apply({
        type: "createRecord",
        values: { title: "a", body: "b" },
      });
      const { recordId } = created.result;

      const undone = await doc.apply({ type: "undo", seq: created.seq });

      expect(await rejectionOf(() => notes.read(recordId))).toBeInstanceOf(UnknownIdError);
      expect(await doc.checkInvariants()).toEqual([]);

      await doc.apply({ type: "undo", seq: undone.seq });

      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(created.seq),
        ...stamped,
        title: "a",
        body: "b",
      });
      expect<number>(
        (await notes.apply({ type: "createRecord", values: {} })).result.recordId,
      ).toBe(recordId + 1);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("is refused with a Conflict when a later entry changed the Record", async () => {
    await withNotes(async (notes, doc) => {
      const [table] = (await doc.schema()).tables;
      const created = await notes.apply({ type: "createRecord", values: { title: "a" } });
      const { recordId } = created.result;
      const { seq: updated } = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(created.seq),
        values: { body: "b" },
      });

      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: created.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: updated,
          touched: [{ kind: "record", tableId: table?.id, recordId }],
        },
      });
      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(updated),
        ...stamped,
        title: "a",
        body: "b",
      });
    });
  });
});

describe("redo", () => {
  test("is the undo of an undo and restores the change", async () => {
    await withNotes(async (notes, doc) => {
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;
      const updated = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const undone = await doc.apply({ type: "undo", seq: updated.seq });

      await doc.apply({ type: "undo", seq: undone.seq });

      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(updated.seq),
        ...stamped,
        title: "b",
        body: null,
      });
    });
  });
});

describe("cancelled pairs", () => {
  test("a later entry that stands undone does not conflict, nor does its undo", async () => {
    await withNotes(async (notes, doc) => {
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;
      const first = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const second = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(first.seq),
        values: { title: "c" },
      });
      await doc.apply({ type: "undo", seq: second.seq });

      await doc.apply({ type: "undo", seq: first.seq });

      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("a later entry and the undo that undid it do not conflict, until a redo puts it back", async () => {
    await withNotes(async (notes, doc) => {
      const [table] = (await doc.schema()).tables;
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;
      const first = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const second = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(first.seq),
        values: { title: "c" },
      });
      const undone = await doc.apply({ type: "undo", seq: second.seq });
      const redone = await doc.apply({ type: "undo", seq: undone.seq });

      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: first.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: second.seq,
          touched: [{ kind: "record", tableId: table?.id, recordId }],
        },
      });

      await doc.apply({ type: "undo", seq: redone.seq });
      await doc.apply({ type: "undo", seq: first.seq });

      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });
});

describe("undo of schema Operations", () => {
  test("of createTable soft deletes the Table, and redo brings it back", async () => {
    await withNotes(async (notes, doc) => {
      const created = await doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [],
      });
      const before = await doc.schema();

      const undone = await doc.apply({ type: "undo", seq: created.seq });

      expect((await doc.schema()).tables.map(({ name }) => name)).toEqual<string[]>(["notes"]);
      expect(await rejectionOf(() => doc.table(created.result.tableId))).toBeInstanceOf(
        UnknownIdError,
      );
      expect(await doc.checkInvariants()).toEqual([]);

      await doc.apply({ type: "undo", seq: undone.seq });

      expect((await doc.schema()).tables).toEqual(before.tables);
      expect((await notes.recordSchema()).shape).toHaveProperty("title");
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("of addField soft deletes the Field, and redo brings it back", async () => {
    await withNotes(async (notes, doc) => {
      const [table] = (await doc.schema()).tables;
      if (table === undefined) throw new Error("notes is described");
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;
      const added = await doc.apply({
        type: "addField",
        tableId: table.id,
        name: "due",
        label: "Due",
        fieldType: "date",
      });

      const undone = await doc.apply({ type: "undo", seq: added.seq });

      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(await doc.checkInvariants()).toEqual([]);

      await doc.apply({ type: "undo", seq: undone.seq });

      expect(await (await doc.table(table.id)).read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
        due: null,
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("of addField is refused with a Conflict when a Record of the Table has a later Version", async () => {
    await withNotes(async (notes, doc) => {
      const [table] = (await doc.schema()).tables;
      if (table === undefined) throw new Error("notes is described");
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;
      const added = await doc.apply({
        type: "addField",
        tableId: table.id,
        name: "due",
        label: "Due",
        fieldType: "date",
      });
      const updated = await (
        await doc.table(table.id)
      ).apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const before = await doc.schema();

      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: added.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: updated.seq,
          touched: [{ kind: "record", tableId: table.id, recordId }],
        },
      });
      expect(await doc.schema()).toEqual(before);
    });
  });

  test("redo of deleteField is refused with a Conflict when a Record of the Table has a later Version", async () => {
    await withNotes(async (notes, doc) => {
      const [table] = (await doc.schema()).tables;
      const body = table?.fields[1];
      if (table === undefined || body === undefined) throw new Error("notes is described");
      const { recordId, version } = (await notes.apply({ type: "createRecord", values: {} }))
        .result;
      const deleted = await doc.apply({ type: "deleteField", fieldId: body.id });
      const undone = await doc.apply({ type: "undo", seq: deleted.seq });
      const updated = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "a" },
      });
      const before = await doc.schema();

      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: undone.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: updated.seq,
          touched: [{ kind: "record", tableId: table.id, recordId }],
        },
      });
      expect(await doc.schema()).toEqual(before);
    });
  });

  test("of addField is allowed when the later write to that Field stands undone", async () => {
    await withNotes(async (notes, doc) => {
      const [table] = (await doc.schema()).tables;
      if (table === undefined) throw new Error("notes is described");
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;
      const added = await doc.apply({
        type: "addField",
        tableId: table.id,
        name: "due",
        label: "Due",
        fieldType: "date",
      });
      const updated = await (
        await doc.table(table.id)
      ).apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { due: "2026-01-01" },
      });
      await doc.apply({ type: "undo", seq: updated.seq });

      await doc.apply({ type: "undo", seq: added.seq });

      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("of createTable is refused with a Conflict when a later entry created a Record in it", async () => {
    await withNotes(async (_, doc) => {
      const created = await doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [],
      });
      const { tableId } = created.result;
      const record = await (await doc.table(tableId)).apply({ type: "createRecord", values: {} });

      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: created.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: record.seq,
          touched: [{ kind: "record", tableId, recordId: record.result.recordId }],
        },
      });
      expect(await (await doc.table(tableId)).read(record.result.recordId)).toEqual<unknown>({
        id: record.result.recordId,
        version: versionAt(record.seq),
        ...stamped,
      });
    });
  });

  test("of createTable is refused with a Conflict when a later entry changed a Record in it", async () => {
    await withNotes(async (_, doc) => {
      const created = await doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [{ name: "title", label: "Title", fieldType: "text" }],
      });
      const { tableId } = created.result;
      const tasks = await doc.table(tableId);
      const { recordId, version } = (await tasks.apply({ type: "createRecord", values: {} }))
        .result;
      const updated = await tasks.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "a" },
      });

      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: created.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: updated.seq,
          touched: [{ kind: "record", tableId, recordId }],
        },
      });
    });
  });

  test("of createTable is refused with a Conflict when a later entry added a Field to it", async () => {
    await withNotes(async (_, doc) => {
      const created = await doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [],
      });
      const { tableId } = created.result;
      const added = await doc.apply({
        type: "addField",
        tableId,
        name: "due",
        label: "Due",
        fieldType: "date",
      });
      const before = await doc.schema();

      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: created.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({ conflict: { reason: "undo", seq: added.seq } });
      expect(error).toHaveProperty(
        ["conflict", "touched"],
        expect.arrayContaining([{ kind: "field", tableId, fieldId: added.result.fieldId }]),
      );
      expect(await doc.schema()).toEqual(before);
    });
  });

  test("of createTable is allowed when the later Record entries in that Table stand undone", async () => {
    await withNotes(async (_, doc) => {
      const created = await doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [],
      });
      const record = await (
        await doc.table(created.result.tableId)
      ).apply({ type: "createRecord", values: {} });
      await doc.apply({ type: "undo", seq: record.seq });

      await doc.apply({ type: "undo", seq: created.seq });

      expect((await doc.schema()).tables.map(({ name }) => name)).toEqual<string[]>(["notes"]);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("of deleteTable and deleteField restores their Names with Values intact", async () => {
    await withNotes(async (notes, doc) => {
      const [table] = (await doc.schema()).tables;
      const title = table?.fields[0];
      if (table === undefined || title === undefined) throw new Error("notes is described");
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;
      const before = await doc.schema();

      const deletedField = await doc.apply({ type: "deleteField", fieldId: title.id });
      const deletedTable = await doc.apply({ type: "deleteTable", tableId: table.id });
      await doc.apply({ type: "undo", seq: deletedTable.seq });
      await doc.apply({ type: "undo", seq: deletedField.seq });

      expect((await doc.schema()).tables).toEqual(before.tables);
      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("of renameTable and renameField restores the previous Name and Label", async () => {
    await withNotes(async (_, doc) => {
      const before = await doc.schema();
      const [table] = before.tables;
      const title = table?.fields[0];
      if (table === undefined || title === undefined) throw new Error("notes is described");

      const table_ = await doc.apply({ type: "renameTable", tableId: table.id, name: "memos" });
      const field = await doc.apply({ type: "renameField", fieldId: title.id, label: "Heading" });
      await doc.apply({ type: "undo", seq: table_.seq });
      await doc.apply({ type: "undo", seq: field.seq });

      expect((await doc.schema()).tables).toEqual(before.tables);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("is refused with a Conflict when a later entry took the Name it would restore", async () => {
    await withNotes(async (_, doc) => {
      const [table] = (await doc.schema()).tables;
      const title = table?.fields[0];
      if (table === undefined || title === undefined) throw new Error("notes is described");
      const deleted = await doc.apply({ type: "deleteField", fieldId: title.id });
      const added = await doc.apply({
        type: "addField",
        tableId: table.id,
        name: "title",
        label: "Title",
        fieldType: "number",
      });
      const before = await doc.schema();

      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: deleted.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: added.seq,
          touched: [{ kind: "fieldName", tableId: table.id, name: "title" }],
        },
      });
      expect(await doc.schema()).toEqual(before);
    });
  });

  test("is refused with a Conflict when a later entry renamed the same Table", async () => {
    await withNotes(async (_, doc) => {
      const [table] = (await doc.schema()).tables;
      if (table === undefined) throw new Error("notes is described");
      const first = await doc.apply({ type: "renameTable", tableId: table.id, name: "memos" });
      const second = await doc.apply({ type: "renameTable", tableId: table.id, label: "Memos" });

      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: first.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({ conflict: { reason: "undo", seq: second.seq } });
      expect(error).toHaveProperty(
        ["conflict", "touched"],
        expect.arrayContaining([{ kind: "table", tableId: table.id }]),
      );
    });
  });

  test("of a Record write is refused with a Conflict when a later entry deleted its Field", async () => {
    await withNotes(async (notes, doc) => {
      const [table] = (await doc.schema()).tables;
      const title = table?.fields[0];
      if (table === undefined || title === undefined) throw new Error("notes is described");
      const { recordId, version } = (await notes.apply({ type: "createRecord", values: {} }))
        .result;
      const updated = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "a" },
      });
      const deleted = await doc.apply({ type: "deleteField", fieldId: title.id });

      const error = await rejectionOf(() => doc.apply({ type: "undo", seq: updated.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: deleted.seq,
          touched: [{ kind: "field", tableId: table.id, fieldId: title.id }],
        },
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });
});

describe("undo of a batch", () => {
  test("of schema Operations reverses the whole batch, last Operation first", async () => {
    await withNotes(async (notes, doc) => {
      const before = await doc.schema();
      const [table] = before.tables;
      const title = table?.fields[0];
      if (table === undefined || title === undefined) throw new Error("notes is described");
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;

      const batch = await doc.apply({
        type: "batch",
        operations: [
          { type: "renameField", fieldId: title.id, name: "heading" },
          { type: "createTable", name: "notes_2", label: "Notes", fields: [] },
          { type: "deleteTable", tableId: table.id },
        ],
      });
      await doc.apply({ type: "undo", seq: batch.seq });

      expect((await doc.schema()).tables).toEqual(before.tables);
      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("of Record Operations reverses every Operation of the batch", async () => {
    await withNotes(async (notes, doc) => {
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;

      const batch = await notes.apply({
        type: "batch",
        operations: [
          { type: "createRecord", values: { title: "b" } },
          { type: "updateRecord", recordId, expectedVersion: version, values: { title: "c" } },
          {
            type: "updateRecord",
            recordId,
            expectedVersion: version,
            values: { title: "d", body: "e" },
          },
        ],
      });
      await doc.apply({ type: "undo", seq: batch.seq });

      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(await rejectionOf(() => notes.read(batch.result[0].recordId))).toBeInstanceOf(
        UnknownIdError,
      );
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("an undo inside a batch is rejected", async () => {
    await withNotes(async (notes, doc) => {
      const created = await notes.apply({ type: "createRecord", values: {} });
      const error = await rejectionOf(() =>
        untyped(doc).apply({ type: "batch", operations: [{ type: "undo", seq: created.seq }] }),
      );

      expect(error).toBeInstanceOf(ZodError);
      expect(await notes.read(created.result.recordId)).toEqual({
        id: created.result.recordId,
        version: versionAt(created.seq),
        ...stamped,
        title: null,
        body: null,
      });
    });
  });
});

describe("host-side undo and redo stacks", () => {
  test("cmd+z, cmd+z, cmd+shift+z, cmd+shift+z undo both changes and redo them", async () => {
    await withNotes(async (notes, doc) => {
      const { recordId, version } = (
        await notes.apply({
          type: "createRecord",
          values: { title: "a" },
        })
      ).result;
      const undoStack: Seq[] = [];
      const redoStack: Seq[] = [];
      const cmdZ = async () => {
        const target = undoStack.pop();
        if (target === undefined) throw new Error("nothing to undo");
        redoStack.push((await doc.apply({ type: "undo", seq: target })).seq);
      };
      const cmdShiftZ = async () => {
        const target = redoStack.pop();
        if (target === undefined) throw new Error("nothing to redo");
        undoStack.push((await doc.apply({ type: "undo", seq: target })).seq);
      };
      const first = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      undoStack.push(first.seq);
      const second = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(first.seq),
        values: { title: "c", body: "d" },
      });
      undoStack.push(second.seq);

      await cmdZ();
      await cmdZ();

      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });

      await cmdShiftZ();

      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(first.seq),
        ...stamped,
        title: "b",
        body: null,
      });

      await cmdShiftZ();

      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(second.seq),
        ...stamped,
        title: "c",
        body: "d",
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });
});
