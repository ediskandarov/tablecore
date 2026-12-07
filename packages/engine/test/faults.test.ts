import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Document, openDocument } from "@tablecore/engine";
import { fieldId, tableId } from "@tablecore/schema";
import { connect } from "@tursodatabase/database";

import { notesTable, writeRaw } from "./support.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const notesDocument = async () => {
  const directory = mkdtempSync(join(tmpdir(), "tablecore-"));
  directories.push(directory);
  const path = join(directory, "document.sqlite");
  const doc = await openDocument(path);
  await doc.apply(notesTable);
  await doc.close();
  return path;
};

const readRaw = async (path: string, queries: Record<string, string>) => {
  const raw = await connect(path, { readonly: true });
  try {
    const rows: Record<string, unknown> = {};
    for (const [key, query] of Object.entries(queries)) rows[key] = await raw.all(query);
    return rows;
  } finally {
    await raw.close();
  }
};

const fileContents = (path: string) =>
  readRaw(path, {
    sqlSchema: "SELECT type, name, sql FROM sqlite_schema ORDER BY name",
    tables: 'SELECT * FROM "_tables" ORDER BY id',
    fields: 'SELECT * FROM "_fields" ORDER BY id',
    notes: 'SELECT * FROM "notes" ORDER BY id',
  });

const failsAfterPreparing = async (sql: string, operation: (doc: Document) => Promise<unknown>) => {
  const path = await notesDocument();
  await writeRaw(path, [sql]);

  const doc = await openDocument(path);
  try {
    const before = { schema: await doc.schema(), file: await fileContents(path) };
    await expect(operation(doc)).rejects.toThrow();
    expect({ schema: await doc.schema(), file: await fileContents(path) }).toEqual(before);
  } finally {
    await doc.close();
  }
};

const notes = tableId.parse(1);
const title = fieldId.parse(1);

describe("an Operation that fails after writing Metadata changes nothing", () => {
  test("createTable when its SQL table already exists", async () => {
    await failsAfterPreparing('CREATE TABLE "tasks" (x)', (doc) =>
      doc.apply({ type: "createTable", name: "tasks", label: "Tasks", fields: [] }),
    );
  });

  test("addField when its Column already exists", async () => {
    await failsAfterPreparing('ALTER TABLE "notes" ADD COLUMN "due"', (doc) =>
      doc.apply({ type: "addField", tableId: notes, name: "due", label: "Due", fieldType: "date" }),
    );
  });

  test("deleteTable when its engine name is taken", async () => {
    await failsAfterPreparing('CREATE TABLE "_table_1" (x)', (doc) =>
      doc.apply({ type: "deleteTable", tableId: notes }),
    );
  });

  test("deleteField when its engine name is taken", async () => {
    await failsAfterPreparing('ALTER TABLE "notes" ADD COLUMN "_field_1"', (doc) =>
      doc.apply({ type: "deleteField", fieldId: title }),
    );
  });

  test("a batch whose second Operation fails keeps nothing of the first", async () => {
    await failsAfterPreparing('CREATE TABLE "tasks" (x)', (doc) =>
      doc.apply({
        type: "batch",
        operations: [
          { type: "createTable", name: "projects", label: "Projects", fields: [] },
          { type: "createTable", name: "tasks", label: "Tasks", fields: [] },
        ],
      }),
    );
  });
});

const metadataContents = (path: string) =>
  readRaw(
    path,
    Object.fromEntries(
      ["sqlite_schema", "_tables", "_fields", "_journal"].map((table) => [
        table,
        `SELECT * FROM "${table}" ORDER BY 1, 2`,
      ]),
    ),
  );

describe("an undo that fails half-way changes nothing", () => {
  test("undo of a batch whose second reversal fails after the first restored the Table", async () => {
    const path = await notesDocument();
    const doc = await openDocument(path);
    const { seq } = await doc.apply({
      type: "batch",
      operations: [
        { type: "renameField", fieldId: title, name: "heading" },
        { type: "deleteTable", tableId: notes },
      ],
    });
    await doc.close();
    await writeRaw(path, ['ALTER TABLE "_table_1" ADD COLUMN "title"']);

    const reopened = await openDocument(path);
    try {
      const before = { schema: await reopened.schema(), file: await metadataContents(path) };
      await expect(reopened.apply({ type: "undo", seq })).rejects.toThrow();
      expect({ schema: await reopened.schema(), file: await metadataContents(path) }).toEqual(
        before,
      );
    } finally {
      await reopened.close();
    }
  });
});

describe("write lock", () => {
  test("an Operation on a file another connection is writing fails before writing anything", async () => {
    const path = await notesDocument();
    const doc = await openDocument(path);
    const other = await connect(path);
    try {
      const before = await doc.schema();
      await other.exec("BEGIN IMMEDIATE");

      await expect(
        doc.apply({ type: "createTable", name: "tasks", label: "Tasks", fields: [] }),
      ).rejects.toThrow();

      await other.exec("ROLLBACK");
      expect(await doc.schema()).toEqual(before);
    } finally {
      await other.close();
      await doc.close();
    }
  });
});
