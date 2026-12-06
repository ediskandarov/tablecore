import { describe, expect, test } from "bun:test";

import { withNotes } from "./support.ts";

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
