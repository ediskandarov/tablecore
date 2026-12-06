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

import { rejectionOf, untyped } from "./support.ts";

type Linked = {
  doc: Document;
  projects: TableId;
  projectIds: RecordId[];
  projectSeqs: Seq[];
  lastSeq: Seq;
  holders: { tableId: TableId; name: string; linkId: FieldId; linkName: string; seq: Seq }[];
};

const withLinked = (holderCount: number, run: (setup: Linked) => void) => {
  const doc = openDocument(":memory:");
  try {
    const projects = doc.apply({
      type: "createTable",
      name: "projects",
      label: "Projects",
      fields: [{ name: "title", label: "Title", fieldType: "text" }],
    }).result.tableId;
    const createdProjects = Array.from({ length: 3 }, () =>
      doc.table(projects).apply({ type: "createRecord", values: {} }),
    );
    const projectIds = createdProjects.map(({ result }) => result.recordId);
    const projectSeqs = createdProjects.map(({ seq }) => seq);
    const holders = Array.from({ length: holderCount }, (_, i) => {
      const name = `holder${i}`;
      const linkName = `link${i}`;
      const created = doc.apply({
        type: "createTable",
        name,
        label: name,
        fields: [{ name: linkName, label: linkName, fieldType: "link", targetTableId: projects }],
      }).result;
      const [linkId] = created.fieldIds;
      if (linkId === undefined) throw new Error("the Link Field is created");
      const { seq } = doc.table(created.tableId).apply({
        type: "createRecord",
        values: { [linkName]: projectIds.slice(i % projectIds.length) },
      });
      return { tableId: created.tableId, name, linkId, linkName, seq };
    });
    const lastSeq = holders.at(-1)?.seq ?? projectSeqs.at(-1);
    if (lastSeq === undefined) throw new Error("entries exist");
    run({ doc, projects, projectIds, projectSeqs, lastSeq, holders });
  } finally {
    doc.close();
  }
};

const stateOf = ({ doc, holders, projects }: Linked) => ({
  schema: doc.schema(),
  records: [projects, ...holders.map(({ tableId }) => tableId)].map((tableId) =>
    [1, 2, 3].map((id) => {
      try {
        return doc.table(tableId).read(recordId.parse(id));
      } catch (error) {
        return error;
      }
    }),
  ),
});

describe("deleteTable of a Table that Link Fields point at", () => {
  test("is rejected with a ZodError at tableId naming those Fields, and the Document is unchanged", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 3 }), (holderCount) => {
        withLinked(holderCount, (setup) => {
          const { doc, projects, holders } = setup;
          const before = stateOf(setup);

          const error = rejectionOf(() => doc.apply({ type: "deleteTable", tableId: projects }));

          expect(error).toBeInstanceOf(ZodError);
          if (!(error instanceof ZodError)) return;
          expect(error.issues.map(({ path }) => path)).toEqual([["tableId"]]);
          for (const { name, linkName } of holders) {
            expect(error.issues[0]?.message).toContain(`${name}.${linkName}`);
          }
          expect(stateOf(setup)).toEqual(before);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

const holderCountArb = fc.integer({ min: 1, max: 3 });

describe("deleting Link Fields and the Table they point at", () => {
  test("a schema batch that deletes the Link Fields and then the Table succeeds, and its undo brings every Link back", () => {
    fc.assert(
      fc.property(holderCountArb, (holderCount) => {
        withLinked(holderCount, (setup) => {
          const { doc, projects, holders } = setup;
          const before = stateOf(setup);

          const [first, ...rest] = [
            ...holders.map(({ linkId }) => ({ type: "deleteField", fieldId: linkId }) as const),
            { type: "deleteTable", tableId: projects } as const,
          ];
          const { seq } = doc.apply({ type: "batch", operations: [first, ...rest] });
          expect<string[]>(doc.schema().tables.map(({ name }) => name)).toEqual(
            holders.map(({ name }) => name),
          );
          expect(doc.checkInvariants()).toEqual([]);

          doc.apply({ type: "undo", seq });

          expect(stateOf(setup)).toEqual({ ...before, schema: doc.schema() });
          expect(doc.schema().tables).toEqual(before.schema.tables);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("a Table with a Link to itself can be deleted, and its undo brings the Links back", () => {
    fc.assert(
      fc.property(fc.array(fc.nat({ max: 2 }), { maxLength: 3 }), (picks) => {
        withLinked(0, ({ doc, projects, projectIds }) => {
          doc.apply({
            type: "addField",
            tableId: projects,
            name: "parents",
            label: "Parents",
            fieldType: "link",
            targetTableId: projects,
          });
          const table = doc.table(projects);
          const [first] = projectIds;
          if (first === undefined) throw new Error("projects exist");
          const parents = [...new Set(picks.map((pick) => projectIds[pick]))];
          untyped(table).apply({
            type: "updateRecord",
            recordId: first,
            expectedVersion: table.read(first).version,
            values: { parents },
          });
          const before = table.read(first);

          const { seq } = doc.apply({ type: "deleteTable", tableId: projects });
          expect(doc.schema().tables).toEqual([]);
          expect(doc.checkInvariants()).toEqual([]);
          doc.apply({ type: "undo", seq });

          expect(table.read(first)).toEqual(before);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });

  test("undo of deleting a Link to its own Table is refused once a linked Record is gone", () => {
    withLinked(0, (setup) => {
      const { doc, projects, projectIds, projectSeqs } = setup;
      const { fieldId } = doc.apply({
        type: "addField",
        tableId: projects,
        name: "parents",
        label: "Parents",
        fieldType: "link",
        targetTableId: projects,
      }).result;
      const table = doc.table(projects);
      const [first, , last] = projectIds;
      const lastCreated = projectSeqs.at(-1);
      if (first === undefined || last === undefined || lastCreated === undefined) {
        throw new Error("projects exist");
      }
      untyped(table).apply({
        type: "updateRecord",
        recordId: first,
        expectedVersion: table.read(first).version,
        values: { parents: [last] },
      });
      const { seq: deleted } = doc.apply({ type: "deleteField", fieldId });
      const { seq: removed } = doc.apply({ type: "undo", seq: lastCreated });

      expectUndoConflict(setup, deleted, removed);
    });
  });
});

describe("undo of deleting a Link Field or the Table holding one", () => {
  test("brings its Links back exactly", () => {
    fc.assert(
      fc.property(holderCountArb, fc.boolean(), (holderCount, wholeTable) => {
        withLinked(holderCount, (setup) => {
          const { doc, holders } = setup;
          const before = stateOf(setup);
          const [holder] = holders;
          if (holder === undefined) throw new Error("a holder exists");

          const { seq } = wholeTable
            ? doc.apply({ type: "deleteTable", tableId: holder.tableId })
            : doc.apply({ type: "deleteField", fieldId: holder.linkId });
          expect(doc.checkInvariants()).toEqual([]);
          doc.apply({ type: "undo", seq });

          expect(stateOf(setup)).toEqual({ ...before, schema: doc.schema() });
          expect(doc.schema().tables).toEqual(before.schema.tables);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

const expectUndoConflict = (setup: Linked, target: Seq, blocker: Seq) => {
  const before = stateOf(setup);
  const error = rejectionOf(() => setup.doc.apply({ type: "undo", seq: target }));
  expect(error).toBeInstanceOf(ConflictError);
  if (error instanceof ConflictError) {
    expect(error.conflict).toMatchObject({ reason: "undo", seq: blocker });
  }
  expect(stateOf(setup)).toEqual(before);
  expect(setup.doc.checkInvariants()).toEqual([]);
};

describe("undo of deleting a Link Field or the Table holding one, once its target is gone", () => {
  test("is refused with a ConflictError when the target Table is not live", () => {
    fc.assert(
      fc.property(holderCountArb, fc.boolean(), (holderCount, wholeTable) => {
        withLinked(holderCount, (setup) => {
          const { doc, projects, holders } = setup;
          const deletions = holders.map((holder, index) =>
            wholeTable && index === 0
              ? doc.apply({ type: "deleteTable", tableId: holder.tableId }).seq
              : doc.apply({ type: "deleteField", fieldId: holder.linkId }).seq,
          );
          const { seq: removed } = doc.apply({ type: "deleteTable", tableId: projects });
          expect(doc.checkInvariants()).toEqual([]);

          for (const deletion of deletions) expectUndoConflict(setup, deletion, removed);
        });
      }),
    );
  });

  test("is refused with a ConflictError when a linked Record is gone, and applies once it is back", () => {
    fc.assert(
      fc.property(holderCountArb, fc.boolean(), (holderCount, wholeTable) => {
        withLinked(holderCount, (setup) => {
          const { doc, holders, projectSeqs } = setup;
          const before = stateOf(setup);
          const deletions = holders.map((holder, index) =>
            wholeTable && index === 0
              ? doc.apply({ type: "deleteTable", tableId: holder.tableId }).seq
              : doc.apply({ type: "deleteField", fieldId: holder.linkId }).seq,
          );
          const lastProject = projectSeqs.at(-1);
          if (lastProject === undefined) throw new Error("projects exist");
          const { seq: removed } = doc.apply({ type: "undo", seq: lastProject });
          expect(doc.checkInvariants()).toEqual([]);

          for (const deletion of deletions) expectUndoConflict(setup, deletion, removed);

          doc.apply({ type: "undo", seq: removed });
          for (const deletion of deletions.toReversed()) doc.apply({ type: "undo", seq: deletion });
          expect(stateOf(setup).records).toEqual(before.records);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

describe("undo of deleting a Link Field whose Links came back to a Record removed before the delete", () => {
  test("is refused with the seq of the later entry that brought back the Link", () => {
    fc.assert(
      fc.property(holderCountArb, fc.boolean(), (holderCount, reversed) => {
        withLinked(holderCount, (setup) => {
          const { doc, holders, projectSeqs } = setup;
          const unwritten = holders
            .toReversed()
            .map(({ seq }) => doc.apply({ type: "undo", seq }).seq)
            .toReversed();
          const lastProject = projectSeqs.at(-1);
          if (lastProject === undefined) throw new Error("projects exist");
          doc.apply({ type: "undo", seq: lastProject });
          const deletions = holders.map(
            ({ linkId }) => doc.apply({ type: "deleteField", fieldId: linkId }).seq,
          );
          const order = reversed ? unwritten.toReversed() : unwritten;
          const broughtBack = new Map(
            order.map((seq) => [seq, doc.apply({ type: "undo", seq }).seq]),
          );
          expect(doc.checkInvariants()).toEqual([]);

          for (const [index, deletion] of deletions.entries()) {
            const blocker = broughtBack.get(unwritten[index] ?? lastProject);
            if (blocker === undefined) throw new Error("the holding Record came back");
            expectUndoConflict(setup, deletion, blocker);
          }
        });
      }),
    );
  });
});

describe("undo that would write a Link to a Record removed before it, into a Link Field made live since", () => {
  test("is refused with the seq of the later entry that made the Link Field live, and changes nothing", () => {
    fc.assert(
      fc.property(holderCountArb, fc.boolean(), (holderCount, reversed) => {
        withLinked(holderCount, (setup) => {
          const { doc, holders, projectSeqs } = setup;
          const unwritten = holders.map(({ seq }) => doc.apply({ type: "undo", seq }).seq);
          const lastProject = projectSeqs.at(-1);
          if (lastProject === undefined) throw new Error("projects exist");
          doc.apply({ type: "undo", seq: lastProject });
          const deletions = holders.map(
            ({ linkId }) => doc.apply({ type: "deleteField", fieldId: linkId }).seq,
          );
          const removedAgain = unwritten.map((seq) => {
            const broughtBack = doc.apply({ type: "undo", seq }).seq;
            return doc.apply({ type: "undo", seq: broughtBack }).seq;
          });
          const relinked = new Map(
            (reversed ? deletions.toReversed() : deletions).map((seq) => [
              seq,
              doc.apply({ type: "undo", seq }).seq,
            ]),
          );
          expect(doc.checkInvariants()).toEqual([]);

          for (const [index, { tableId, linkId }] of holders.entries()) {
            const target = removedAgain[index];
            const blocker = relinked.get(deletions[index] ?? lastProject);
            if (target === undefined || blocker === undefined) throw new Error("each holder");
            const before = stateOf(setup);

            const error = rejectionOf(() => doc.apply({ type: "undo", seq: target }));

            expect(error).toBeInstanceOf(ConflictError);
            if (error instanceof ConflictError) {
              expect(error.conflict).toEqual({
                reason: "undo",
                seq: blocker,
                touched: [{ kind: "field", tableId, fieldId: linkId }],
              });
            }
            expect(stateOf(setup)).toEqual(before);
            expect(doc.checkInvariants()).toEqual([]);
          }
        });
      }),
    );
  });
});

describe("undo of createRecord of a Record that a restored Link Field points at", () => {
  test("is refused with the seq of the undo that made the Link Field live again", () => {
    fc.assert(
      fc.property(holderCountArb, fc.boolean(), (holderCount, wholeTable) => {
        withLinked(holderCount, (setup) => {
          const { doc, holders, projectSeqs } = setup;
          const deletions = holders.map((holder) =>
            wholeTable
              ? doc.apply({ type: "deleteTable", tableId: holder.tableId }).seq
              : doc.apply({ type: "deleteField", fieldId: holder.linkId }).seq,
          );
          const lastProject = projectSeqs.at(-1);
          if (lastProject === undefined) throw new Error("projects exist");
          const { seq: removed } = doc.apply({ type: "undo", seq: lastProject });
          const { seq: back } = doc.apply({ type: "undo", seq: removed });
          const [relinked] = deletions.map((seq) => doc.apply({ type: "undo", seq }).seq);
          if (relinked === undefined) throw new Error("a Link Field came back");
          expect(doc.checkInvariants()).toEqual([]);

          expectUndoConflict(setup, back, relinked);
        });
      }),
    );
  });
});

describe("Links of a deleted Link Field", () => {
  test("block neither deleteTable of the target nor undo of createRecord of a linked Record", () => {
    fc.assert(
      fc.property(holderCountArb, (holderCount) => {
        withLinked(holderCount, ({ doc, projects, holders, projectSeqs }) => {
          for (const { linkId } of holders) doc.apply({ type: "deleteField", fieldId: linkId });

          for (const created of projectSeqs.toReversed()) {
            doc.apply({ type: "undo", seq: created });
            expect(doc.checkInvariants()).toEqual([]);
          }
          doc.apply({ type: "deleteTable", tableId: projects });

          expect(doc.schema().tables.map(({ id }) => id)).toEqual(
            holders.map(({ tableId }) => tableId),
          );
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});

const linkedTableStateOf = (doc: Document, holders: readonly TableId[]) => ({
  schema: doc.schema(),
  records: holders.map((tableId) =>
    [1, 2].map((id) => {
      try {
        return doc.table(tableId).read(recordId.parse(id));
      } catch (error) {
        return error;
      }
    }),
  ),
});

describe("undo that would delete a Table that live Link Fields point at", () => {
  test("is refused with a ConflictError naming the entry in effect that made a Link Field live, and changes nothing", () => {
    fc.assert(
      fc.property(
        fc.array(fc.boolean(), { minLength: 1, maxLength: 3 }),
        fc.boolean(),
        fc.boolean(),
        (byCreate, restored, reversed) => {
          const doc = openDocument(":memory:");
          try {
            const created = doc.apply({ type: "createTable", name: "p", label: "P", fields: [] });
            const projects = created.result.tableId;
            const holders = byCreate.map((withLink, index) => {
              const link = {
                name: "l",
                label: "L",
                fieldType: "link",
                targetTableId: projects,
              } satisfies FieldInput;
              const table = doc.apply({
                type: "createTable",
                name: `h${index}`,
                label: `H${index}`,
                fields: withLink ? [link] : [],
              });
              const { tableId } = table.result;
              const added = withLink
                ? undefined
                : doc.apply({ type: "addField", tableId, ...link });
              doc.table(tableId).apply({ type: "createRecord", values: {} });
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
              const deleted = holders.map(
                ({ fieldId }) => doc.apply({ type: "deleteField", fieldId }).seq,
              );
              const removed = doc.apply({ type: "deleteTable", tableId: projects }).seq;
              target = doc.apply({ type: "undo", seq: removed }).seq;
              const relinked = (reversed ? deleted.toReversed() : deleted).map(
                (seq) => doc.apply({ type: "undo", seq }).seq,
              );
              blocker = relinked.at(-1);
              for (const [index, seq] of relinked.entries()) {
                const holder = holders[reversed ? holders.length - 1 - index : index];
                if (holder !== undefined) holder.madeLive = seq;
              }
            }
            if (blocker === undefined) throw new Error("a Link Field was made live");
            const holderIds = holders.map(({ tableId }) => tableId);
            const before = linkedTableStateOf(doc, holderIds);

            const error = rejectionOf(() => doc.apply({ type: "undo", seq: target }));

            expect(error).toBeInstanceOf(ConflictError);
            if (error instanceof ConflictError) {
              expect(error.conflict).toEqual({
                reason: "undo",
                seq: blocker,
                touched: touchedBy(blocker),
              });
            }
            expect(linkedTableStateOf(doc, holderIds)).toEqual(before);
            expect(doc.checkInvariants()).toEqual([]);
          } finally {
            doc.close();
          }
        },
      ),
    );
  });
});

const deletionArb = fc.constantFrom("none", "field", "table", "fieldThenTable");

describe("prune", () => {
  test("drops the link tables of Link Fields deleted in dropped entries, and kept entries still undo", () => {
    fc.assert(
      fc.property(
        fc.array(deletionArb, { minLength: 1, maxLength: 3 }),
        fc.boolean(),
        fc.nat({ max: 6 }),
        (deletions, dropTarget, keepLast) => {
          withLinked(deletions.length, (setup) => {
            const { doc, projects, holders } = setup;
            const before = stateOf(setup);
            const deleted = holders.flatMap((holder, index) => {
              const deletion = deletions[index];
              const field =
                deletion === "field" || deletion === "fieldThenTable"
                  ? [doc.apply({ type: "deleteField", fieldId: holder.linkId }).seq]
                  : [];
              const table =
                deletion === "table" || deletion === "fieldThenTable"
                  ? [doc.apply({ type: "deleteTable", tableId: holder.tableId }).seq]
                  : [];
              return [...field, ...table];
            });
            const targetDeleted = dropTarget && deletions.every((deletion) => deletion !== "none");
            const target = targetDeleted
              ? [doc.apply({ type: "deleteTable", tableId: projects }).seq]
              : [];
            const lastSeq = [setup.lastSeq, ...deleted, ...target].at(-1) ?? setup.lastSeq;
            const live = stateOf(setup);

            doc.prune({ keepLast });

            expect(doc.checkInvariants()).toEqual([]);
            expect(stateOf(setup)).toEqual(live);
            const kept = deleted.filter((seq) => seq > lastSeq - keepLast);
            if (targetDeleted) return;
            for (const seq of kept.toReversed()) {
              doc.apply({ type: "undo", seq });
              expect(doc.checkInvariants()).toEqual([]);
            }
            if (kept.length === deleted.length) {
              expect(stateOf(setup).records).toEqual(before.records);
            }
          });
        },
      ),
    );
  });
});
