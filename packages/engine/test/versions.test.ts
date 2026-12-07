import { describe, expect, test } from "bun:test";

import { ConflictError, type Document, openDocument } from "@tablecore/engine";
import { type CreateTableResult, recordId, seq } from "@tablecore/schema";
import fc from "fast-check";

import {
  corruptDocument,
  notesTable,
  rejectionOf,
  stamped,
  untyped,
  versionAt,
  withNotes,
  withTempFile,
  writeRaw,
} from "./support.ts";

describe("Record Versions", () => {
  test("a created Record's Version is the seq of its createRecord", async () => {
    await withNotes(async (notes) => {
      const created = await notes.apply({ type: "createRecord", values: { title: "a" } });

      expect(created.result.version).toBe(versionAt(created.seq));
      expect(await notes.read(created.result.recordId)).toEqual({
        id: created.result.recordId,
        version: versionAt(created.seq),
        ...stamped,
        title: "a",
        body: null,
      });
    });
  });

  test("updateRecord states the Version it was based on and returns the new one", async () => {
    await withNotes(async (notes) => {
      const created = await notes.apply({ type: "createRecord", values: { title: "a" } });
      const { recordId, version } = created.result;

      const updated = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: { body: "b" },
      });

      expect(updated.result).toEqual({ version: versionAt(updated.seq) });
      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(updated.seq),
        ...stamped,
        title: "a",
        body: "b",
      });
    });
  });

  test("a stale expectedVersion is refused with a Conflict carrying the current Version, and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 20 }).filter((stale) => stale !== 3),
        async (stale) => {
          await withNotes(async (notes, doc) => {
            const { recordId } = (
              await notes.apply({
                type: "createRecord",
                values: { title: "a" },
              })
            ).result;
            const current = await notes.apply({
              type: "updateRecord",
              recordId,
              expectedVersion: versionAt(2),
              values: { title: "b" },
            });
            expect(current.seq).toBe(seq.parse(3));
            const before = await notes.read(recordId);

            const error = await rejectionOf(() =>
              notes.apply({
                type: "updateRecord",
                recordId,
                expectedVersion: versionAt(stale),
                values: { title: "lost" },
              }),
            );

            expect(error).toBeInstanceOf(ConflictError);
            expect(error).toMatchObject({
              conflict: { reason: "version", recordId, version: versionAt(current.seq) },
              path: [],
            });
            expect(await notes.read(recordId)).toEqual(before);
            expect((await notes.apply({ type: "createRecord", values: {} })).seq).toBe(
              seq.parse(4),
            );
            expect(await doc.checkInvariants()).toEqual([]);
          });
        },
      ),
    );
  });

  test("updateRecord without an expectedVersion is refused by Zod", async () => {
    await withNotes(async (notes) => {
      const { recordId } = (await notes.apply({ type: "createRecord", values: {} })).result;

      expect(
        await rejectionOf(() =>
          untyped(notes).apply({ type: "updateRecord", recordId, values: {} }),
        ),
      ).toMatchObject({ name: "ZodError", issues: [{ path: ["expectedVersion"] }] });
    });
  });

  test("two updates of one Record in a batch both state the Version before the batch", async () => {
    await withNotes(async (notes, doc) => {
      const { recordId, version } = (await notes.apply({ type: "createRecord", values: {} }))
        .result;

      const batch = await notes.apply({
        type: "batch",
        operations: [
          { type: "updateRecord", recordId, expectedVersion: version, values: { title: "a" } },
          { type: "updateRecord", recordId, expectedVersion: version, values: { body: "b" } },
        ],
      });

      expect(batch.result).toEqual([
        { version: versionAt(batch.seq) },
        { version: versionAt(batch.seq) },
      ]);
      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(batch.seq),
        ...stamped,
        title: "a",
        body: "b",
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("a batch stating a Version the batch produced is refused at that Operation", async () => {
    await withNotes(async (notes) => {
      const { recordId, version } = (await notes.apply({ type: "createRecord", values: {} }))
        .result;
      const next = versionAt(version + 1);

      const error = await rejectionOf(() =>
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
      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: null,
        body: null,
      });
    });
  });

  test("a Record created earlier in the batch has no Version before it, so updating it is refused", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 5 }), async (stated) => {
        await withNotes(async (notes, doc) => {
          await notes.apply({ type: "createRecord", values: {} });
          const created = recordId.parse(2);

          const error = await rejectionOf(() =>
            notes.apply({
              type: "batch",
              operations: [
                { type: "createRecord", values: { title: "a" } },
                {
                  type: "updateRecord",
                  recordId: created,
                  expectedVersion: versionAt(stated),
                  values: { title: "b" },
                },
              ],
            }),
          );

          expect(error).toBeInstanceOf(ConflictError);
          expect(error).toMatchObject({
            conflict: { reason: "version", recordId: created },
            path: ["operations", 1],
          });
          expect(await rejectionOf(() => notes.read(created))).toMatchObject({
            name: "UnknownIdError",
          });
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("undo gives a Record back its earlier Version, and redo the entry's", async () => {
    await withNotes(async (notes, doc) => {
      const created = await notes.apply({ type: "createRecord", values: { title: "a" } });
      const { recordId } = created.result;
      const updated = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: created.result.version,
        values: { title: "b" },
      });

      const undone = await doc.apply({ type: "undo", seq: updated.seq });
      expect(await notes.read(recordId)).toMatchObject({
        version: versionAt(created.seq),
        title: "a",
      });

      await doc.apply({ type: "undo", seq: undone.seq });
      expect(await notes.read(recordId)).toMatchObject({
        version: versionAt(updated.seq),
        title: "b",
      });
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("an updateRecord that writes no Value still changes the Record, so undo of its createRecord conflicts", async () => {
    await withNotes(async (notes, doc) => {
      const created = await notes.apply({ type: "createRecord", values: {} });
      const { recordId, version } = created.result;
      const updated = await notes.apply({
        type: "updateRecord",
        recordId,
        expectedVersion: version,
        values: {},
      });

      expect((await notes.read(recordId)).version).toBe(versionAt(updated.seq));
      expect(await rejectionOf(() => doc.apply({ type: "undo", seq: created.seq }))).toMatchObject({
        conflict: { reason: "undo", seq: updated.seq },
      });
    });
  });

  test("undo and redo of createRecord give the Record back its Version", async () => {
    await withNotes(async (notes, doc) => {
      const created = await notes.apply({ type: "createRecord", values: { title: "a" } });
      const undone = await doc.apply({ type: "undo", seq: created.seq });
      await doc.apply({ type: "undo", seq: undone.seq });

      expect(await notes.read(created.result.recordId)).toMatchObject({
        version: versionAt(created.seq),
      });
    });
  });

  test("undo of a batch that updated one Record twice gives back the Version before the batch", async () => {
    await withNotes(async (notes, doc) => {
      const { recordId, version } = (await notes.apply({ type: "createRecord", values: {} }))
        .result;
      const batch = await notes.apply({
        type: "batch",
        operations: [
          { type: "updateRecord", recordId, expectedVersion: version, values: { title: "a" } },
          { type: "updateRecord", recordId, expectedVersion: version, values: { title: "b" } },
        ],
      });

      const undone = await doc.apply({ type: "undo", seq: batch.seq });
      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version,
        ...stamped,
        title: null,
        body: null,
      });

      await doc.apply({ type: "undo", seq: undone.seq });
      expect(await notes.read(recordId)).toEqual({
        id: recordId,
        version: versionAt(batch.seq),
        ...stamped,
        title: "b",
        body: null,
      });
    });
  });
});

const twoRecords = async (doc: Document, { tableId }: CreateTableResult) => {
  const notes = await doc.table(tableId);
  await notes.apply({ type: "createRecord", values: { title: "a" } });
  await notes.apply({ type: "createRecord", values: { title: "b" } });
};

describe("checkInvariants() detects a wrong Version", () => {
  test.each([
    ["the seq of a schema entry", 1],
    ["the seq of an entry that changed another Record", 3],
    ["a seq past the Journal", 999],
  ])("a Record whose Version is %s", async (_, wrong) => {
    const { result, violations } = await corruptDocument(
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

  test("a Version older than every entry kept after pruning is no violation", async () => {
    const { violations } = await corruptDocument(notesTable, [], async (doc, created) => {
      await twoRecords(doc, created);
      await doc.prune({ keepLast: 1 });
    });

    expect(violations).toEqual([]);
  });

  test("after pruning, a Version naming a kept entry that changed another Record is reported", async () => {
    const { violations } = await corruptDocument(
      notesTable,
      [`UPDATE notes SET version = 2 WHERE id = 2`],
      async (doc, created) => {
        await twoRecords(doc, created);
        await doc.prune({ keepLast: 2 });
      },
    );

    expect(violations).toMatchObject([{ invariant: "version", version: 2 }]);
  });

  test("after pruning every entry, a Version past the Journal is reported and not accepted", async () => {
    await withTempFile(async (path) => {
      const created = await openDocument(path);
      const { result } = await created.apply(notesTable);
      await twoRecords(created, result);
      await created.prune({ keepLast: 0 });
      await created.close();

      await writeRaw(path, [`UPDATE notes SET version = 999 WHERE id = 1`]);

      const doc = await openDocument(path);
      try {
        const notes = await doc.table(result.tableId);
        const id = recordId.parse(1);
        expect(await doc.checkInvariants()).toEqual<unknown>([
          { invariant: "version", tableId: result.tableId, recordId: id, version: 999 },
        ]);

        const error = await rejectionOf(() =>
          notes.apply({
            type: "updateRecord",
            recordId: id,
            expectedVersion: versionAt(999),
            values: { title: "x" },
          }),
        );

        expect(error).toBeInstanceOf(ConflictError);
        expect(error).toMatchObject({ conflict: { reason: "version", recordId: id } });
        expect(await notes.read(id)).toMatchObject({ version: 999, title: "a" });
      } finally {
        await doc.close();
      }
    });
  });
});
