import { describe, expect, test } from "bun:test";

import { ConflictError, UnknownIdError } from "@tablecore/engine";
import { seq } from "@tablecore/schema";

import { withNotes } from "./support.ts";

const rejectionOf = (attempt: () => unknown) => {
  try {
    attempt();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
};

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
          { type: "updateRecord", recordId: created.result.recordId, values: { body: "b" } },
        ],
      });

      expect<number[]>([created.seq, renamed.seq, batch.seq]).toEqual([2, 3, 4]);
    });
  });
});

describe("undo of updateRecord", () => {
  test("restores the old Values of the changed Fields only", () => {
    withNotes((notes, doc) => {
      const { recordId } = notes.apply({
        type: "createRecord",
        values: { title: "a", body: "b" },
      }).result;
      const { seq: updated } = notes.apply({
        type: "updateRecord",
        recordId,
        values: { title: "changed" },
      });
      notes.apply({ type: "updateRecord", recordId, values: { body: "kept" } });

      const undone = doc.apply({ type: "undo", seq: updated });

      expect(undone).toEqual({ seq: seq.parse(updated + 2), result: {} });
      expect(notes.read(recordId)).toEqual({ id: recordId, title: "a", body: "kept" });
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("is refused with a Conflict when a later entry changed the same Field of the Record", () => {
    withNotes((notes, doc) => {
      const [table] = doc.schema().tables;
      if (table === undefined) throw new Error("notes is described");
      const { recordId } = notes.apply({ type: "createRecord", values: { title: "a" } }).result;
      const { seq: first } = notes.apply({
        type: "updateRecord",
        recordId,
        values: { title: "b" },
      });
      const { seq: second } = notes.apply({
        type: "updateRecord",
        recordId,
        values: { title: "c" },
      });

      const error = rejectionOf(() => doc.apply({ type: "undo", seq: first }));

      expect(error).toBeInstanceOf(ConflictError);
      expect(error).toMatchObject({
        seq: second,
        touched: [{ kind: "value", tableId: table.id, recordId, fieldId: table.fields[0]?.id }],
      });
      expect(notes.read(recordId)).toEqual({ id: recordId, title: "c", body: null });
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
