import { describe, expect, test } from "bun:test";

import { ConflictError, UnknownIdError } from "@tablecore/engine";
import { revision, type Seq, seq } from "@tablecore/schema";
import { ZodError } from "zod";

import { rejectionOf, stamped, untyped, versionAt, withNotes } from "./support.ts";

describe("Journal", () => {
  test("every apply, on the schema or on Records, returns the next seq", () => {
    withNotes((notes, doc) => {
      const [table] = doc.schema().tables;
      if (table === undefined) throw new Error("notes is described");

      const created = notes.apply({ type: "createRecord", values: { title: "a" } });
      const renamed = doc.apply({ type: "renameTable", tableId: table.id, label: "Memos" });
      const batch = notes.apply({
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
  test("restores the old Values of the changed Fields and the Record's earlier Version", () => {
    withNotes((notes, doc) => {
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a", body: "b" },
      }).result;
      const { seq: updated } = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "changed" },
      });

      const undone = doc.apply({ type: "undo", seq: updated });

      expect(undone).toEqual({
        seq: seq.parse(updated + 1),
        revision: revision.parse(1),
        result: {},
      });
      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: "b",
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("is refused with a Conflict when a later entry changed the same Field of the Record", () => {
    withNotes((notes, doc) => {
      const [table] = doc.schema().tables;
      if (table === undefined) throw new Error("notes is described");
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;
      const { seq: first } = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const { seq: second } = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(first),
        values: { title: "c" },
      });

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: first }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: second,
          touched: [{ kind: "record", tableId: table.id, recordId }],
        },
      });
      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(second),
        ...stamped,
        title: "c",
        body: null,
      });
    });
  });

  test("is refused with a Conflict when a later entry changed another Field of the Record", () => {
    withNotes((notes, doc) => {
      const [table] = doc.schema().tables;
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;
      const { seq: first } = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const { seq: second } = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(first),
        values: { body: "c" },
      });

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: first }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: second,
          touched: [{ kind: "record", tableId: table?.id, recordId }],
        },
      });
      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(second),
        ...stamped,
        title: "b",
        body: "c",
      });
    });
  });

  test("of a seq that is not in the Journal is an UnknownIdError", () => {
    withNotes((_, doc) => {
      const error = rejectionOf(() => doc.apply({ type: "undo", seq: seq.parse(99) }));

      expect(error).toBeInstanceOf(UnknownIdError);
      expect(error).toMatchObject({ kind: "seq", id: 99 });
    });
  });
});

describe("undo of createRecord", () => {
  test("deletes the Record, and redo inserts it again with the same id and Values", () => {
    withNotes((notes, doc) => {
      const created = notes.apply({ type: "createRecord", values: { title: "a", body: "b" } });
      const { recordId } = created.result;

      const undone = doc.apply({ type: "undo", seq: created.seq });

      expect(() => notes.read(recordId)).toThrow(UnknownIdError);
      expect(doc.checkInvariants()).toEqual([]);

      doc.apply({ type: "undo", seq: undone.seq });

      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(created.seq),
        ...stamped,
        title: "a",
        body: "b",
      });
      expect<number>(notes.apply({ type: "createRecord", values: {} }).result.recordId).toBe(
        recordId + 1,
      );
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("is refused with a Conflict when a later entry changed the Record", () => {
    withNotes((notes, doc) => {
      const [table] = doc.schema().tables;
      const created = notes.apply({ type: "createRecord", values: { title: "a" } });
      const { recordId } = created.result;
      const { seq: updated } = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(created.seq),
        values: { body: "b" },
      });

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: created.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: updated,
          touched: [{ kind: "record", tableId: table?.id, recordId }],
        },
      });
      expect(notes.read(recordId)).toEqual({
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
  test("is the undo of an undo and restores the change", () => {
    withNotes((notes, doc) => {
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;
      const updated = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const undone = doc.apply({ type: "undo", seq: updated.seq });

      doc.apply({ type: "undo", seq: undone.seq });

      expect(notes.read(recordId)).toEqual({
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
  test("a later entry that stands undone does not conflict, nor does its undo", () => {
    withNotes((notes, doc) => {
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;
      const first = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const second = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(first.seq),
        values: { title: "c" },
      });
      doc.apply({ type: "undo", seq: second.seq });

      doc.apply({ type: "undo", seq: first.seq });

      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("a later entry and the undo that undid it do not conflict, until a redo puts it back", () => {
    withNotes((notes, doc) => {
      const [table] = doc.schema().tables;
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;
      const first = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const second = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(first.seq),
        values: { title: "c" },
      });
      const undone = doc.apply({ type: "undo", seq: second.seq });
      const redone = doc.apply({ type: "undo", seq: undone.seq });

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: first.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: second.seq,
          touched: [{ kind: "record", tableId: table?.id, recordId }],
        },
      });

      doc.apply({ type: "undo", seq: redone.seq });
      doc.apply({ type: "undo", seq: first.seq });

      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });
});

describe("undo of schema Operations", () => {
  test("of createTable soft deletes the Table, and redo brings it back", () => {
    withNotes((notes, doc) => {
      const created = doc.apply({ type: "createTable", name: "tasks", label: "Tasks", fields: [] });
      const before = doc.schema();

      const undone = doc.apply({ type: "undo", seq: created.seq });

      expect(doc.schema().tables.map(({ name }) => name)).toEqual<string[]>(["notes"]);
      expect(() => doc.table(created.result.tableId)).toThrow(UnknownIdError);
      expect(doc.checkInvariants()).toEqual([]);

      doc.apply({ type: "undo", seq: undone.seq });

      expect(doc.schema().tables).toEqual(before.tables);
      expect(notes.recordSchema().shape).toHaveProperty("title");
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("of addField soft deletes the Field, and redo brings it back", () => {
    withNotes((notes, doc) => {
      const [table] = doc.schema().tables;
      if (table === undefined) throw new Error("notes is described");
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;
      const added = doc.apply({
        type: "addField",
        tableId: table.id,
        name: "due",
        label: "Due",
        fieldType: "date",
      });

      const undone = doc.apply({ type: "undo", seq: added.seq });

      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(doc.checkInvariants()).toEqual([]);

      doc.apply({ type: "undo", seq: undone.seq });

      expect(doc.table(table.id).read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
        due: null,
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("of addField is refused with a Conflict when a Record of the Table has a later Version", () => {
    withNotes((notes, doc) => {
      const [table] = doc.schema().tables;
      if (table === undefined) throw new Error("notes is described");
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;
      const added = doc.apply({
        type: "addField",
        tableId: table.id,
        name: "due",
        label: "Due",
        fieldType: "date",
      });
      const updated = doc.table(table.id).apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      const before = doc.schema();

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: added.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: updated.seq,
          touched: [{ kind: "record", tableId: table.id, recordId }],
        },
      });
      expect(doc.schema()).toEqual(before);
    });
  });

  test("redo of deleteField is refused with a Conflict when a Record of the Table has a later Version", () => {
    withNotes((notes, doc) => {
      const [table] = doc.schema().tables;
      const body = table?.fields[1];
      if (table === undefined || body === undefined) throw new Error("notes is described");
      const { recordId, version } = notes.apply({ type: "createRecord", values: {} }).result;
      const deleted = doc.apply({ type: "deleteField", fieldId: body.id });
      const undone = doc.apply({ type: "undo", seq: deleted.seq });
      const updated = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "a" },
      });
      const before = doc.schema();

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: undone.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: updated.seq,
          touched: [{ kind: "record", tableId: table.id, recordId }],
        },
      });
      expect(doc.schema()).toEqual(before);
    });
  });

  test("of addField is allowed when the later write to that Field stands undone", () => {
    withNotes((notes, doc) => {
      const [table] = doc.schema().tables;
      if (table === undefined) throw new Error("notes is described");
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;
      const added = doc.apply({
        type: "addField",
        tableId: table.id,
        name: "due",
        label: "Due",
        fieldType: "date",
      });
      const updated = doc.table(table.id).apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { due: "2026-01-01" },
      });
      doc.apply({ type: "undo", seq: updated.seq });

      doc.apply({ type: "undo", seq: added.seq });

      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("of createTable is refused with a Conflict when a later entry created a Record in it", () => {
    withNotes((_, doc) => {
      const created = doc.apply({ type: "createTable", name: "tasks", label: "Tasks", fields: [] });
      const { tableId } = created.result;
      const record = doc.table(tableId).apply({ type: "createRecord", values: {} });

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: created.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: record.seq,
          touched: [{ kind: "record", tableId, recordId: record.result.recordId }],
        },
      });
      expect(doc.table(tableId).read(record.result.recordId)).toEqual<unknown>({
        id: record.result.recordId,
        version: versionAt(record.seq),
        ...stamped,
      });
    });
  });

  test("of createTable is refused with a Conflict when a later entry changed a Record in it", () => {
    withNotes((_, doc) => {
      const created = doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [{ name: "title", label: "Title", fieldType: "text" }],
      });
      const { tableId } = created.result;
      const tasks = doc.table(tableId);
      const { recordId, version } = tasks.apply({ type: "createRecord", values: {} }).result;
      const updated = tasks.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "a" },
      });

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: created.seq }));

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

  test("of createTable is refused with a Conflict when a later entry added a Field to it", () => {
    withNotes((_, doc) => {
      const created = doc.apply({ type: "createTable", name: "tasks", label: "Tasks", fields: [] });
      const { tableId } = created.result;
      const added = doc.apply({
        type: "addField",
        tableId,
        name: "due",
        label: "Due",
        fieldType: "date",
      });
      const before = doc.schema();

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: created.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({ conflict: { reason: "undo", seq: added.seq } });
      expect(error).toHaveProperty(
        ["conflict", "touched"],
        expect.arrayContaining([{ kind: "field", tableId, fieldId: added.result.fieldId }]),
      );
      expect(doc.schema()).toEqual(before);
    });
  });

  test("of createTable is allowed when the later Record entries in that Table stand undone", () => {
    withNotes((_, doc) => {
      const created = doc.apply({ type: "createTable", name: "tasks", label: "Tasks", fields: [] });
      const record = doc.table(created.result.tableId).apply({ type: "createRecord", values: {} });
      doc.apply({ type: "undo", seq: record.seq });

      doc.apply({ type: "undo", seq: created.seq });

      expect(doc.schema().tables.map(({ name }) => name)).toEqual<string[]>(["notes"]);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("of deleteTable and deleteField restores their Names with Values intact", () => {
    withNotes((notes, doc) => {
      const [table] = doc.schema().tables;
      const title = table?.fields[0];
      if (table === undefined || title === undefined) throw new Error("notes is described");
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;
      const before = doc.schema();

      const deletedField = doc.apply({ type: "deleteField", fieldId: title.id });
      const deletedTable = doc.apply({ type: "deleteTable", tableId: table.id });
      doc.apply({ type: "undo", seq: deletedTable.seq });
      doc.apply({ type: "undo", seq: deletedField.seq });

      expect(doc.schema().tables).toEqual(before.tables);
      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("of renameTable and renameField restores the previous Name and Label", () => {
    withNotes((_, doc) => {
      const before = doc.schema();
      const [table] = before.tables;
      const title = table?.fields[0];
      if (table === undefined || title === undefined) throw new Error("notes is described");

      const table_ = doc.apply({ type: "renameTable", tableId: table.id, name: "memos" });
      const field = doc.apply({ type: "renameField", fieldId: title.id, label: "Heading" });
      doc.apply({ type: "undo", seq: table_.seq });
      doc.apply({ type: "undo", seq: field.seq });

      expect(doc.schema().tables).toEqual(before.tables);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("is refused with a Conflict when a later entry took the Name it would restore", () => {
    withNotes((_, doc) => {
      const [table] = doc.schema().tables;
      const title = table?.fields[0];
      if (table === undefined || title === undefined) throw new Error("notes is described");
      const deleted = doc.apply({ type: "deleteField", fieldId: title.id });
      const added = doc.apply({
        type: "addField",
        tableId: table.id,
        name: "title",
        label: "Title",
        fieldType: "number",
      });
      const before = doc.schema();

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: deleted.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: added.seq,
          touched: [{ kind: "fieldName", tableId: table.id, name: "title" }],
        },
      });
      expect(doc.schema()).toEqual(before);
    });
  });

  test("is refused with a Conflict when a later entry renamed the same Table", () => {
    withNotes((_, doc) => {
      const [table] = doc.schema().tables;
      if (table === undefined) throw new Error("notes is described");
      const first = doc.apply({ type: "renameTable", tableId: table.id, name: "memos" });
      const second = doc.apply({ type: "renameTable", tableId: table.id, label: "Memos" });

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: first.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({ conflict: { reason: "undo", seq: second.seq } });
      expect(error).toHaveProperty(
        ["conflict", "touched"],
        expect.arrayContaining([{ kind: "table", tableId: table.id }]),
      );
    });
  });

  test("of a Record write is refused with a Conflict when a later entry deleted its Field", () => {
    withNotes((notes, doc) => {
      const [table] = doc.schema().tables;
      const title = table?.fields[0];
      if (table === undefined || title === undefined) throw new Error("notes is described");
      const { recordId, version } = notes.apply({ type: "createRecord", values: {} }).result;
      const updated = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "a" },
      });
      const deleted = doc.apply({ type: "deleteField", fieldId: title.id });

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: updated.seq }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        conflict: {
          reason: "undo",
          seq: deleted.seq,
          touched: [{ kind: "field", tableId: table.id, fieldId: title.id }],
        },
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });
});

describe("undo of a batch", () => {
  test("of schema Operations reverses the whole batch, last Operation first", () => {
    withNotes((notes, doc) => {
      const before = doc.schema();
      const [table] = before.tables;
      const title = table?.fields[0];
      if (table === undefined || title === undefined) throw new Error("notes is described");
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;

      const batch = doc.apply({
        type: "batch",
        operations: [
          { type: "renameField", fieldId: title.id, name: "heading" },
          { type: "createTable", name: "notes_2", label: "Notes", fields: [] },
          { type: "deleteTable", tableId: table.id },
        ],
      });
      doc.apply({ type: "undo", seq: batch.seq });

      expect(doc.schema().tables).toEqual(before.tables);
      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("of Record Operations reverses every Operation of the batch", () => {
    withNotes((notes, doc) => {
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;

      const batch = notes.apply({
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
      doc.apply({ type: "undo", seq: batch.seq });

      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });
      expect(() => notes.read(batch.result[0].recordId)).toThrow(UnknownIdError);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("an undo inside a batch is rejected", () => {
    withNotes((notes, doc) => {
      const created = notes.apply({ type: "createRecord", values: {} });
      const error = rejectionOf(() =>
        untyped(doc).apply({ type: "batch", operations: [{ type: "undo", seq: created.seq }] }),
      );

      expect(error).toBeInstanceOf(ZodError);
      expect(notes.read(created.result.recordId)).toEqual({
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
  test("cmd+z, cmd+z, cmd+shift+z, cmd+shift+z undo both changes and redo them", () => {
    withNotes((notes, doc) => {
      const { recordId, version } = notes.apply({
        type: "createRecord",
        values: { title: "a" },
      }).result;
      const undoStack: Seq[] = [];
      const redoStack: Seq[] = [];
      const cmdZ = () => {
        const target = undoStack.pop();
        if (target === undefined) throw new Error("nothing to undo");
        redoStack.push(doc.apply({ type: "undo", seq: target }).seq);
      };
      const cmdShiftZ = () => {
        const target = redoStack.pop();
        if (target === undefined) throw new Error("nothing to redo");
        undoStack.push(doc.apply({ type: "undo", seq: target }).seq);
      };
      const first = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { title: "b" },
      });
      undoStack.push(first.seq);
      const second = notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: versionAt(first.seq),
        values: { title: "c", body: "d" },
      });
      undoStack.push(second.seq);

      cmdZ();
      cmdZ();

      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: "a",
        body: null,
      });

      cmdShiftZ();

      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(first.seq),
        ...stamped,
        title: "b",
        body: null,
      });

      cmdShiftZ();

      expect(notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(second.seq),
        ...stamped,
        title: "c",
        body: "d",
      });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });
});
