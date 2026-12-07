import { describe, expect, test } from "bun:test";

import { ConflictError, type Document, openDocument, UnknownIdError } from "@tablecore/engine";
import {
  type ApplyOptions,
  fieldId,
  type RenameTableInput,
  revision,
  type SchemaOperationInput,
  tableId,
} from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import {
  fieldNameTaken,
  outcomeOf,
  rejectionOf,
  tableNameTaken,
  takenOf,
  untyped,
  validName,
} from "./support.ts";

const deep = process.env["TABLECORE_DEEP_TESTS"] === "1";

const notes = tableId.parse(1);
const tags = tableId.parse(2);
const title = fieldId.parse(1);
const done = fieldId.parse(2);
const unknownId = 999;

const setup = [
  {
    type: "createTable",
    name: "notes",
    label: "Notes",
    fields: [
      { name: "title", label: "Title", fieldType: "text" },
      { name: "done", label: "Done", fieldType: "checkbox" },
    ],
  },
  {
    type: "createTable",
    name: "tags",
    label: "Tags",
    fields: [{ name: "title", label: "Title", fieldType: "text" }],
  },
] as const;

const withSetup = async <T>(run: (doc: Document) => Promise<T>) => {
  const doc = await openDocument(":memory:");
  try {
    await doc.apply({ type: "batch", operations: setup });
    return await run(doc);
  } finally {
    await doc.close();
  }
};

const freeName = validName.filter((name) => !["notes", "tags", "title", "done"].includes(name));

const label = fc.constantFrom("A", "B", " Label ");

const applyOne = (doc: Document, op: SchemaOperationInput, options?: ApplyOptions) => {
  switch (op.type) {
    case "createTable":
      return doc.apply(op, options);
    case "addField":
      return doc.apply(op, options);
    case "renameTable":
      return doc.apply(op, options);
    case "renameField":
      return doc.apply(op, options);
    case "deleteTable":
      return doc.apply(op, options);
    case "deleteField":
      return doc.apply(op, options);
  }
};

type Taking = {
  repeatable: boolean;
  op: (name: string, label: string) => SchemaOperationInput;
};

const takingTableName: Taking[] = [
  {
    repeatable: true,
    op: (name, label) => ({ type: "createTable", name, label, fields: [] }),
  },
  { repeatable: false, op: (name) => ({ type: "renameTable", tableId: notes, name }) },
  { repeatable: false, op: (name) => ({ type: "renameTable", tableId: tags, name }) },
];

const takingFieldName: Taking[] = [
  {
    repeatable: true,
    op: (name, label) => ({ type: "addField", tableId: notes, name, label, fieldType: "text" }),
  },
  { repeatable: false, op: (name) => ({ type: "renameField", fieldId: title, name }) },
  { repeatable: false, op: (name) => ({ type: "renameField", fieldId: done, name }) },
];

const call = (taking: Taking[]) =>
  fc.record({
    taking: fc.constantFrom(...taking),
    label,
    before: fc.option(fc.nat({ max: 2 }), { freq: 2 }),
  });

const pair = fc.oneof(
  ...(
    [
      ["table", takingTableName],
      ["field", takingFieldName],
    ] as const
  ).map(([kind, taking]) =>
    fc
      .record({
        kind: fc.constant(kind),
        name: freeName,
        first: call(taking),
        second: call(taking),
      })
      .filter(({ first, second }) => first.taking.repeatable || first.taking !== second.taking),
  ),
);

type Call = { taking: Taking; label: string; before: number | null };

const relabel: RenameTableInput = { type: "renameTable", tableId: tags, label: "Relabeled" };

const inputOf = (name: string, { taking, label, before }: Call) => {
  const op = taking.op(name, label);
  if (before === null) return { apply: (doc: Document) => applyOne(doc, op), path: ["name"] };
  const [first, ...rest] = [...Array.from({ length: before }, () => relabel), op];
  return {
    apply: (doc: Document) => doc.apply({ type: "batch", operations: [first, ...rest] }),
    path: ["operations", before, "name"],
  };
};

describe("a taken Name", () => {
  test("of two Operations started at once taking one Name, the first applies and the second is refused with a NameTakenError", async () => {
    await fc.assert(
      fc.asyncProperty(pair, async ({ kind, name, first, second }) => {
        const firstIn = inputOf(name, first);
        const secondIn = inputOf(name, second);
        const alone = await withSetup(async (doc) => {
          await firstIn.apply(doc);
          return doc.schema();
        });

        await withSetup(async (doc) => {
          const [applied, refused] = await Promise.all([
            outcomeOf(firstIn.apply(doc)),
            outcomeOf(secondIn.apply(doc)),
          ]);

          expect(applied).toHaveProperty("value");
          expect("error" in refused && takenOf(refused.error)).toEqual(
            kind === "table"
              ? tableNameTaken(name, secondIn.path)
              : fieldNameTaken(notes, name, secondIn.path),
          );
          expect(await doc.schema()).toEqual(alone);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
      { numRuns: deep ? 300 : 60 },
    );
  });

  const takenBySetup: SchemaOperationInput[] = [
    { type: "createTable", name: "tags", label: "Again", fields: [] },
    { type: "addField", tableId: notes, name: "done", label: "Again", fieldType: "text" },
    { type: "renameTable", tableId: notes, name: "tags" },
    { type: "renameField", fieldId: title, name: "done" },
  ];

  test("is checked after a stale expectedRevision, which is refused with a ConflictError of reason revision", async () => {
    await withSetup(async (doc) => {
      const before = await doc.schema();
      for (const op of takenBySetup) {
        const error = await rejectionOf(() =>
          applyOne(doc, op, { expectedRevision: revision.parse(before.revision - 1) }),
        );

        expect(error instanceof ConflictError && error.conflict).toEqual<unknown>({
          reason: "revision",
          revision: before.revision,
        });
        expect(await doc.schema()).toEqual(before);
      }
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("is checked after an unknown id, which is refused with an UnknownIdError", async () => {
    const unknownIds = [
      {
        op: { type: "addField", tableId: unknownId, name: "done", label: "A", fieldType: "text" },
        kind: "table",
        path: [],
      },
      {
        op: { type: "renameTable", tableId: unknownId, name: "tags" },
        kind: "table",
        path: [],
      },
      { op: { type: "renameField", fieldId: unknownId, name: "done" }, kind: "field", path: [] },
      {
        op: {
          type: "createTable",
          name: "tags",
          label: "Again",
          fields: [{ name: "to", label: "To", fieldType: "link", targetTableId: unknownId }],
        },
        kind: "table",
        path: ["fields", 0, "targetTableId"],
      },
      {
        op: {
          type: "addField",
          tableId: notes,
          name: "done",
          label: "Again",
          fieldType: "link",
          targetTableId: unknownId,
        },
        kind: "table",
        path: ["targetTableId"],
      },
    ];
    await withSetup(async (doc) => {
      const before = await doc.schema();
      for (const { op, kind, path } of unknownIds) {
        const error = await rejectionOf(() => untyped(doc).apply(op));

        expect(error).toBeInstanceOf(UnknownIdError);
        expect(error).toMatchObject({ kind, id: unknownId, path });
        expect(await doc.schema()).toEqual(before);
      }
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("is checked after invalid input, which is refused with a ZodError", async () => {
    await withSetup(async (doc) => {
      const before = await doc.schema();
      for (const op of takenBySetup) {
        const error = await rejectionOf(() => untyped(doc).apply({ ...op, label: "" }));

        expect(error).toBeInstanceOf(ZodError);
        expect(error instanceof ZodError && error.issues.map(({ path }) => path)).toEqual([
          ["label"],
        ]);
        expect(await doc.schema()).toEqual(before);
      }
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });
});
