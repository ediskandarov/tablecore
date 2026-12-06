import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Document, openDocument } from "@tablecore/engine";
import { fieldId, tableId } from "@tablecore/schema";

import { notesTable } from "./support.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

const notesDocument = () => {
  const directory = mkdtempSync(join(tmpdir(), "tablecore-"));
  directories.push(directory);
  const path = join(directory, "document.sqlite");
  const doc = openDocument(path);
  doc.apply(notesTable);
  doc.close();
  return path;
};

const fileContents = (path: string) => {
  const raw = new Database(path, { readonly: true });
  try {
    return {
      sqlSchema: raw.query("SELECT type, name, sql FROM sqlite_schema ORDER BY name").all(),
      tables: raw.query('SELECT * FROM "_tables" ORDER BY id').all(),
      fields: raw.query('SELECT * FROM "_fields" ORDER BY id').all(),
      notes: raw.query('SELECT * FROM "notes" ORDER BY id').all(),
    };
  } finally {
    raw.close();
  }
};

const failsAfterPreparing = (sql: string, operation: (doc: Document) => unknown) => {
  const path = notesDocument();
  const raw = new Database(path);
  raw.run(sql);
  raw.close();

  const doc = openDocument(path);
  try {
    const before = { schema: doc.schema(), file: fileContents(path) };
    expect(() => operation(doc)).toThrow();
    expect({ schema: doc.schema(), file: fileContents(path) }).toEqual(before);
  } finally {
    doc.close();
  }
};

const notes = tableId.parse(1);
const title = fieldId.parse(1);

describe("an Operation that fails after writing Metadata changes nothing", () => {
  test("createTable when its SQL table already exists", () => {
    failsAfterPreparing('CREATE TABLE "tasks" (x)', (doc) =>
      doc.apply({ type: "createTable", name: "tasks", label: "Tasks", fields: [] }),
    );
  });

  test("addField when its Column already exists", () => {
    failsAfterPreparing('ALTER TABLE "notes" ADD COLUMN "due"', (doc) =>
      doc.apply({ type: "addField", tableId: notes, name: "due", label: "Due", fieldType: "date" }),
    );
  });

  test("deleteTable when its engine name is taken", () => {
    failsAfterPreparing('CREATE TABLE "_table_1" (x)', (doc) =>
      doc.apply({ type: "deleteTable", tableId: notes }),
    );
  });

  test("deleteField when its engine name is taken", () => {
    failsAfterPreparing('ALTER TABLE "notes" ADD COLUMN "_field_1"', (doc) =>
      doc.apply({ type: "deleteField", fieldId: title }),
    );
  });

  test("a batch whose second Operation fails keeps nothing of the first", () => {
    failsAfterPreparing('CREATE TABLE "tasks" (x)', (doc) =>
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

const metadataContents = (path: string) => {
  const raw = new Database(path, { readonly: true });
  try {
    return ["sqlite_schema", "_tables", "_fields", "_journal"].map((table) =>
      raw.query(`SELECT * FROM "${table}" ORDER BY 1, 2`).all(),
    );
  } finally {
    raw.close();
  }
};

describe("an undo that fails half-way changes nothing", () => {
  test("undo of a batch whose second reversal fails after the first restored the Table", () => {
    const path = notesDocument();
    const doc = openDocument(path);
    const { seq } = doc.apply({
      type: "batch",
      operations: [
        { type: "renameField", fieldId: title, name: "heading" },
        { type: "deleteTable", tableId: notes },
      ],
    });
    doc.close();
    const raw = new Database(path);
    raw.run('ALTER TABLE "_table_1" ADD COLUMN "title"');
    raw.close();

    const reopened = openDocument(path);
    try {
      const before = { schema: reopened.schema(), file: metadataContents(path) };
      expect(() => reopened.apply({ type: "undo", seq })).toThrow();
      expect({ schema: reopened.schema(), file: metadataContents(path) }).toEqual(before);
    } finally {
      reopened.close();
    }
  });
});

describe("write lock", () => {
  test("an Operation on a file another connection is writing fails before writing anything", () => {
    const path = notesDocument();
    const doc = openDocument(path);
    const other = new Database(path);
    try {
      const before = doc.schema();
      other.run("BEGIN IMMEDIATE");

      expect(() =>
        doc.apply({ type: "createTable", name: "tasks", label: "Tasks", fields: [] }),
      ).toThrow();

      other.run("ROLLBACK");
      expect(doc.schema()).toEqual(before);
    } finally {
      other.close();
      doc.close();
    }
  });
});
