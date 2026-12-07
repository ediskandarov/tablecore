import { describe, expect, test } from "bun:test";

import { ConflictError, type Document, openDocument } from "@tablecore/engine";
import {
  type FieldId,
  type FieldInput,
  type RecordId,
  recordId,
  type Seq,
  type TableId,
  type Touch,
} from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import { rejectionOf, sequentially, untyped } from "./support.ts";

type Linked = {
  doc: Document;
  projects: TableId;
  projectIds: RecordId[];
  projectSeqs: Seq[];
  lastSeq: Seq;
  holders: { tableId: TableId; name: string; linkId: FieldId; linkName: string; seq: Seq }[];
};

const withLinked = async (holderCount: number, run: (setup: Linked) => Promise<void> | void) => {
  const doc = await openDocument(":memory:");
  try {
    const projects = (
      await doc.apply({
        type: "createTable",
        name: "projects",
        label: "Projects",
        fields: [{ name: "title", label: "Title", fieldType: "text" }],
      })
    ).result.tableId;
    const createdProjects = await sequentially(Array.from({ length: 3 }), async () =>
      (await doc.table(projects)).apply({ type: "createRecord", values: {} }),
    );
    const projectIds = createdProjects.map(({ result }) => result.recordId);
    const projectSeqs = createdProjects.map(({ seq }) => seq);
    const holders = await sequentially(Array.from({ length: holderCount }), async (_, i) => {
      const name = `holder${i}`;
      const linkName = `link${i}`;
      const created = (
        await doc.apply({
          type: "createTable",
          name,
          label: name,
          fields: [{ name: linkName, label: linkName, fieldType: "link", targetTableId: projects }],
        })
      ).result;
      const [linkId] = created.fieldIds;
      if (linkId === undefined) throw new Error("the Link Field is created");
      const { seq } = await (
        await doc.table(created.tableId)
      ).apply({
        type: "createRecord",
        values: { [linkName]: projectIds.slice(i % projectIds.length) },
      });
      return { tableId: created.tableId, name, linkId, linkName, seq };
    });
    const lastSeq = holders.at(-1)?.seq ?? projectSeqs.at(-1);
    if (lastSeq === undefined) throw new Error("entries exist");
    await run({ doc, projects, projectIds, projectSeqs, lastSeq, holders });
  } finally {
    await doc.close();
  }
};

const stateOf = async ({ doc, holders, projects }: Linked) => ({
  schema: await doc.schema(),
  records: await sequentially([projects, ...holders.map(({ tableId }) => tableId)], (tableId) =>
    sequentially([1, 2, 3], async (id) => {
      try {
        return await (await doc.table(tableId)).read(recordId.parse(id));
      } catch (error) {
        return error;
      }
    }),
  ),
});

describe("deleteTable of a Table that Link Fields point at", () => {
  test("is rejected with a ZodError at tableId naming those Fields, and the Document is unchanged", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (holderCount) => {
        await withLinked(holderCount, async (setup) => {
          const { doc, projects, holders } = setup;
          const before = await stateOf(setup);

          const error = await rejectionOf(() =>
            doc.apply({ type: "deleteTable", tableId: projects }),
          );

          expect(error).toBeInstanceOf(ZodError);
          if (!(error instanceof ZodError)) return;
          expect(error.issues.map(({ path }) => path)).toEqual([["tableId"]]);
          for (const { name, linkName } of holders) {
            expect(error.issues[0]?.message).toContain(`${name}.${linkName}`);
          }
          expect(await stateOf(setup)).toEqual(before);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

const holderCountArb = fc.integer({ min: 1, max: 3 });

describe("deleting Link Fields and the Table they point at", () => {
  test("a schema batch that deletes the Link Fields and then the Table succeeds, and its undo brings every Link back", async () => {
    await fc.assert(
      fc.asyncProperty(holderCountArb, async (holderCount) => {
        await withLinked(holderCount, async (setup) => {
          const { doc, projects, holders } = setup;
          const before = await stateOf(setup);

          const [first, ...rest] = [
            ...holders.map(({ linkId }) => ({ type: "deleteField", fieldId: linkId }) as const),
            { type: "deleteTable", tableId: projects } as const,
          ];
          const { seq } = await doc.apply({ type: "batch", operations: [first, ...rest] });
          expect<string[]>((await doc.schema()).tables.map(({ name }) => name)).toEqual(
            holders.map(({ name }) => name),
          );
          expect(await doc.checkInvariants()).toEqual([]);

          await doc.apply({ type: "undo", seq });

          expect(await stateOf(setup)).toEqual({ ...before, schema: await doc.schema() });
          expect((await doc.schema()).tables).toEqual(before.schema.tables);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("a Table with a Link to itself can be deleted, and its undo brings the Links back", async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(fc.nat({ max: 2 }), { maxLength: 3 }), async (picks) => {
        await withLinked(0, async ({ doc, projects, projectIds }) => {
          await doc.apply({
            type: "addField",
            tableId: projects,
            name: "parents",
            label: "Parents",
            fieldType: "link",
            targetTableId: projects,
          });
          const table = await doc.table(projects);
          const [first] = projectIds;
          if (first === undefined) throw new Error("projects exist");
          const parents = [...new Set(picks.map((pick) => projectIds[pick]))];
          await untyped(table).apply({
            type: "updateRecord",
            recordId: first,
            expectedVersion: (await table.read(first)).version,
            values: { parents },
          });
          const before = await table.read(first);

          const { seq } = await doc.apply({ type: "deleteTable", tableId: projects });
          expect((await doc.schema()).tables).toEqual([]);
          expect(await doc.checkInvariants()).toEqual([]);
          await doc.apply({ type: "undo", seq });

          expect(await table.read(first)).toEqual(before);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("undo of deleting a Link to its own Table is refused once a linked Record is gone", async () => {
    await withLinked(0, async (setup) => {
      const { doc, projects, projectIds, projectSeqs } = setup;
      const { fieldId } = (
        await doc.apply({
          type: "addField",
          tableId: projects,
          name: "parents",
          label: "Parents",
          fieldType: "link",
          targetTableId: projects,
        })
      ).result;
      const table = await doc.table(projects);
      const [first, , last] = projectIds;
      const lastCreated = projectSeqs.at(-1);
      if (first === undefined || last === undefined || lastCreated === undefined) {
        throw new Error("projects exist");
      }
      await untyped(table).apply({
        type: "updateRecord",
        recordId: first,
        expectedVersion: (await table.read(first)).version,
        values: { parents: [last] },
      });
      const { seq: deleted } = await doc.apply({ type: "deleteField", fieldId });
      const { seq: removed } = await doc.apply({ type: "undo", seq: lastCreated });

      await expectUndoConflict(setup, deleted, removed);
    });
  });
});

describe("undo of deleting a Link Field or the Table holding one", () => {
  test("brings its Links back exactly", async () => {
    await fc.assert(
      fc.asyncProperty(holderCountArb, fc.boolean(), async (holderCount, wholeTable) => {
        await withLinked(holderCount, async (setup) => {
          const { doc, holders } = setup;
          const before = await stateOf(setup);
          const [holder] = holders;
          if (holder === undefined) throw new Error("a holder exists");

          const { seq } = wholeTable
            ? await doc.apply({ type: "deleteTable", tableId: holder.tableId })
            : await doc.apply({ type: "deleteField", fieldId: holder.linkId });
          expect(await doc.checkInvariants()).toEqual([]);
          await doc.apply({ type: "undo", seq });

          expect(await stateOf(setup)).toEqual({ ...before, schema: await doc.schema() });
          expect((await doc.schema()).tables).toEqual(before.schema.tables);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

const expectUndoConflict = async (setup: Linked, target: Seq, blocker: Seq) => {
  const before = await stateOf(setup);
  const error = await rejectionOf(() => setup.doc.apply({ type: "undo", seq: target }));
  expect(error).toBeInstanceOf(ConflictError);
  if (error instanceof ConflictError) {
    expect(error.conflict).toMatchObject({ reason: "undo", seq: blocker });
  }
  expect(await stateOf(setup)).toEqual(before);
  expect(await setup.doc.checkInvariants()).toEqual([]);
};

describe("undo of deleting a Link Field or the Table holding one, once its target is gone", () => {
  test("is refused with a ConflictError when the target Table is not live", async () => {
    await fc.assert(
      fc.asyncProperty(holderCountArb, fc.boolean(), async (holderCount, wholeTable) => {
        await withLinked(holderCount, async (setup) => {
          const { doc, projects, holders } = setup;
          const deletions = await sequentially(holders, async (holder, index) =>
            wholeTable && index === 0
              ? (await doc.apply({ type: "deleteTable", tableId: holder.tableId })).seq
              : (await doc.apply({ type: "deleteField", fieldId: holder.linkId })).seq,
          );
          const { seq: removed } = await doc.apply({ type: "deleteTable", tableId: projects });
          expect(await doc.checkInvariants()).toEqual([]);

          for (const deletion of deletions) await expectUndoConflict(setup, deletion, removed);
        });
      }),
    );
  });

  test("is refused with a ConflictError when a linked Record is gone, and applies once it is back", async () => {
    await fc.assert(
      fc.asyncProperty(holderCountArb, fc.boolean(), async (holderCount, wholeTable) => {
        await withLinked(holderCount, async (setup) => {
          const { doc, holders, projectSeqs } = setup;
          const before = await stateOf(setup);
          const deletions = await sequentially(holders, async (holder, index) =>
            wholeTable && index === 0
              ? (await doc.apply({ type: "deleteTable", tableId: holder.tableId })).seq
              : (await doc.apply({ type: "deleteField", fieldId: holder.linkId })).seq,
          );
          const lastProject = projectSeqs.at(-1);
          if (lastProject === undefined) throw new Error("projects exist");
          const { seq: removed } = await doc.apply({ type: "undo", seq: lastProject });
          expect(await doc.checkInvariants()).toEqual([]);

          for (const deletion of deletions) await expectUndoConflict(setup, deletion, removed);

          await doc.apply({ type: "undo", seq: removed });
          for (const deletion of deletions.toReversed())
            await doc.apply({ type: "undo", seq: deletion });
          expect((await stateOf(setup)).records).toEqual(before.records);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

describe("undo of deleting a Link Field whose Links came back to a Record removed before the delete", () => {
  test("is refused with the seq of the later entry that brought back the Link", async () => {
    await fc.assert(
      fc.asyncProperty(holderCountArb, fc.boolean(), async (holderCount, reversed) => {
        await withLinked(holderCount, async (setup) => {
          const { doc, holders, projectSeqs } = setup;
          const unwritten = (
            await sequentially(
              holders.toReversed(),
              async ({ seq }) => (await doc.apply({ type: "undo", seq })).seq,
            )
          ).toReversed();
          const lastProject = projectSeqs.at(-1);
          if (lastProject === undefined) throw new Error("projects exist");
          await doc.apply({ type: "undo", seq: lastProject });
          const deletions = await sequentially(
            holders,
            async ({ linkId }) => (await doc.apply({ type: "deleteField", fieldId: linkId })).seq,
          );
          const order = reversed ? unwritten.toReversed() : unwritten;
          const broughtBack = new Map(
            await sequentially(order, async (seq) => [
              seq,
              (await doc.apply({ type: "undo", seq })).seq,
            ]),
          );
          expect(await doc.checkInvariants()).toEqual([]);

          for (const [index, deletion] of deletions.entries()) {
            const blocker = broughtBack.get(unwritten[index] ?? lastProject);
            if (blocker === undefined) throw new Error("the holding Record came back");
            await expectUndoConflict(setup, deletion, blocker);
          }
        });
      }),
    );
  });
});

describe("undo that would write a Link to a Record removed before it, into a Link Field made live since", () => {
  test("is refused with the seq of the later entry that made the Link Field live, and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(holderCountArb, fc.boolean(), async (holderCount, reversed) => {
        await withLinked(holderCount, async (setup) => {
          const { doc, holders, projectSeqs } = setup;
          const unwritten = await sequentially(
            holders,
            async ({ seq }) => (await doc.apply({ type: "undo", seq })).seq,
          );
          const lastProject = projectSeqs.at(-1);
          if (lastProject === undefined) throw new Error("projects exist");
          await doc.apply({ type: "undo", seq: lastProject });
          const deletions = await sequentially(
            holders,
            async ({ linkId }) => (await doc.apply({ type: "deleteField", fieldId: linkId })).seq,
          );
          const removedAgain = await sequentially(unwritten, async (seq) => {
            const broughtBack = (await doc.apply({ type: "undo", seq })).seq;
            return (await doc.apply({ type: "undo", seq: broughtBack })).seq;
          });
          const relinked = new Map(
            await sequentially(reversed ? deletions.toReversed() : deletions, async (seq) => [
              seq,
              (await doc.apply({ type: "undo", seq })).seq,
            ]),
          );
          expect(await doc.checkInvariants()).toEqual([]);

          for (const [index, { tableId, linkId }] of holders.entries()) {
            const target = removedAgain[index];
            const blocker = relinked.get(deletions[index] ?? lastProject);
            if (target === undefined || blocker === undefined) throw new Error("each holder");
            const before = await stateOf(setup);

            const error = await rejectionOf(() => doc.apply({ type: "undo", seq: target }));

            expect(error).toBeInstanceOf(ConflictError);
            if (error instanceof ConflictError) {
              expect(error.conflict).toEqual({
                reason: "undo",
                seq: blocker,
                touched: [{ kind: "field", tableId, fieldId: linkId }],
              });
            }
            expect(await stateOf(setup)).toEqual(before);
            expect(await doc.checkInvariants()).toEqual([]);
          }
        });
      }),
    );
  });
});

describe("undo of createRecord of a Record that a restored Link Field points at", () => {
  test("is refused with the seq of the undo that made the Link Field live again", async () => {
    await fc.assert(
      fc.asyncProperty(holderCountArb, fc.boolean(), async (holderCount, wholeTable) => {
        await withLinked(holderCount, async (setup) => {
          const { doc, holders, projectSeqs } = setup;
          const deletions = await sequentially(holders, async (holder) =>
            wholeTable
              ? (await doc.apply({ type: "deleteTable", tableId: holder.tableId })).seq
              : (await doc.apply({ type: "deleteField", fieldId: holder.linkId })).seq,
          );
          const lastProject = projectSeqs.at(-1);
          if (lastProject === undefined) throw new Error("projects exist");
          const { seq: removed } = await doc.apply({ type: "undo", seq: lastProject });
          const { seq: back } = await doc.apply({ type: "undo", seq: removed });
          const [relinked] = await sequentially(
            deletions,
            async (seq) => (await doc.apply({ type: "undo", seq })).seq,
          );
          if (relinked === undefined) throw new Error("a Link Field came back");
          expect(await doc.checkInvariants()).toEqual([]);

          await expectUndoConflict(setup, back, relinked);
        });
      }),
    );
  });
});

describe("Links of a deleted Link Field", () => {
  test("block neither deleteTable of the target nor undo of createRecord of a linked Record", async () => {
    await fc.assert(
      fc.asyncProperty(holderCountArb, async (holderCount) => {
        await withLinked(holderCount, async ({ doc, projects, holders, projectSeqs }) => {
          for (const { linkId } of holders)
            await doc.apply({ type: "deleteField", fieldId: linkId });

          for (const created of projectSeqs.toReversed()) {
            await doc.apply({ type: "undo", seq: created });
            expect(await doc.checkInvariants()).toEqual([]);
          }
          await doc.apply({ type: "deleteTable", tableId: projects });

          expect((await doc.schema()).tables.map(({ id }) => id)).toEqual(
            holders.map(({ tableId }) => tableId),
          );
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

const linkedTableStateOf = async (doc: Document, holders: readonly TableId[]) => ({
  schema: await doc.schema(),
  records: await sequentially(holders, (tableId) =>
    sequentially([1, 2], async (id) => {
      try {
        return await (await doc.table(tableId)).read(recordId.parse(id));
      } catch (error) {
        return error;
      }
    }),
  ),
});

describe("undo that would delete a Table that live Link Fields point at", () => {
  test("is refused with a ConflictError naming the entry in effect that made a Link Field live, and changes nothing", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.boolean(), { minLength: 1, maxLength: 3 }),
        fc.boolean(),
        fc.boolean(),
        async (byCreate, restored, reversed) => {
          const doc = await openDocument(":memory:");
          try {
            const created = await doc.apply({
              type: "createTable",
              name: "p",
              label: "P",
              fields: [],
            });
            const projects = created.result.tableId;
            const holders = await sequentially(byCreate, async (withLink, index) => {
              const link = {
                name: "l",
                label: "L",
                fieldType: "link",
                targetTableId: projects,
              } satisfies FieldInput;
              const table = await doc.apply({
                type: "createTable",
                name: `h${index}`,
                label: `H${index}`,
                fields: withLink ? [link] : [],
              });
              const { tableId } = table.result;
              const added = withLink
                ? undefined
                : await doc.apply({ type: "addField", tableId, ...link });
              await (await doc.table(tableId)).apply({ type: "createRecord", values: {} });
              const fieldId = added?.result.fieldId ?? table.result.fieldIds[0];
              if (fieldId === undefined) throw new Error("the Link Field");
              return { tableId, fieldId, madeLive: added?.seq ?? table.seq };
            });
            const touchedBy = (seq: Seq) =>
              holders
                .filter(({ madeLive }) => madeLive === seq)
                .map(
                  ({ tableId, fieldId }) => ({ kind: "field", tableId, fieldId }) satisfies Touch,
                );
            let target = created.seq;
            let blocker = holders.at(-1)?.madeLive;
            if (restored) {
              const deleted = await sequentially(
                holders,
                async ({ fieldId }) => (await doc.apply({ type: "deleteField", fieldId })).seq,
              );
              const removed = (await doc.apply({ type: "deleteTable", tableId: projects })).seq;
              target = (await doc.apply({ type: "undo", seq: removed })).seq;
              const relinked = await sequentially(
                reversed ? deleted.toReversed() : deleted,
                async (seq) => (await doc.apply({ type: "undo", seq })).seq,
              );
              blocker = relinked.at(-1);
              for (const [index, seq] of relinked.entries()) {
                const holder = holders[reversed ? holders.length - 1 - index : index];
                if (holder !== undefined) holder.madeLive = seq;
              }
            }
            if (blocker === undefined) throw new Error("a Link Field was made live");
            const holderIds = holders.map(({ tableId }) => tableId);
            const before = await linkedTableStateOf(doc, holderIds);

            const error = await rejectionOf(() => doc.apply({ type: "undo", seq: target }));

            expect(error).toBeInstanceOf(ConflictError);
            if (error instanceof ConflictError) {
              expect(error.conflict).toEqual({
                reason: "undo",
                seq: blocker,
                touched: touchedBy(blocker),
              });
            }
            expect(await linkedTableStateOf(doc, holderIds)).toEqual(before);
            expect(await doc.checkInvariants()).toEqual([]);
          } finally {
            await doc.close();
          }
        },
      ),
    );
  });
});

const deletionArb = fc.constantFrom("none", "field", "table", "fieldThenTable");

describe("prune", () => {
  test("drops the link tables of Link Fields deleted in dropped entries, and kept entries still undo", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(deletionArb, { minLength: 1, maxLength: 3 }),
        fc.boolean(),
        fc.nat({ max: 6 }),
        async (deletions, dropTarget, keepLast) => {
          await withLinked(deletions.length, async (setup) => {
            const { doc, projects, holders } = setup;
            const before = await stateOf(setup);
            const deleted = (
              await sequentially(holders, async (holder, index) => {
                const deletion = deletions[index];
                const field =
                  deletion === "field" || deletion === "fieldThenTable"
                    ? [(await doc.apply({ type: "deleteField", fieldId: holder.linkId })).seq]
                    : [];
                const table =
                  deletion === "table" || deletion === "fieldThenTable"
                    ? [(await doc.apply({ type: "deleteTable", tableId: holder.tableId })).seq]
                    : [];
                return [...field, ...table];
              })
            ).flat();
            const targetDeleted = dropTarget && deletions.every((deletion) => deletion !== "none");
            const target = targetDeleted
              ? [(await doc.apply({ type: "deleteTable", tableId: projects })).seq]
              : [];
            const lastSeq = [setup.lastSeq, ...deleted, ...target].at(-1) ?? setup.lastSeq;
            const live = await stateOf(setup);

            await doc.prune({ keepLast });

            expect(await doc.checkInvariants()).toEqual([]);
            expect(await stateOf(setup)).toEqual(live);
            const kept = deleted.filter((seq) => seq > lastSeq - keepLast);
            if (targetDeleted) return;
            for (const seq of kept.toReversed()) {
              await doc.apply({ type: "undo", seq });
              expect(await doc.checkInvariants()).toEqual([]);
            }
            if (kept.length === deleted.length) {
              expect((await stateOf(setup)).records).toEqual(before.records);
            }
          });
        },
      ),
    );
  });
});
