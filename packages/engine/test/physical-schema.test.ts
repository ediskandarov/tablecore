import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Document, openDocument, type Violation } from "@tablecore/engine";
import type { CreateTableResult } from "@tablecore/schema";

import { notesTable } from "./support.ts";

const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true });
});

type Created = CreateTableResult<typeof notesTable.fields>;

const corruptAfter = (setup: (doc: Document, result: Created) => void, ...corruption: string[]) => {
  const directory = mkdtempSync(join(tmpdir(), "tablecore-"));
  directories.push(directory);
  const path = join(directory, "document.sqlite");

  const created = openDocument(path);
  const { result } = created.apply(notesTable);
  setup(created, result);
  expect(created.checkInvariants()).toEqual([]);
  created.close();

  const raw = new Database(path);
  for (const sql of corruption) raw.run(sql);
  raw.close();

  const reopened = openDocument(path);
  try {
    return { result, violations: reopened.checkInvariants() };
  } finally {
    reopened.close();
  }
};

const corrupt = (...corruption: string[]) => corruptAfter(() => {}, ...corruption);

const corruptedNotes = (...corruption: string[]): Violation[] => corrupt(...corruption).violations;

describe("checkInvariants() detects a physical schema that drifted from Metadata", () => {
  test("an extra user table", () => {
    expect(corruptedNotes(`CREATE TABLE extra (x)`)).toEqual([
      { invariant: "physicalSchema", problem: "extraTable", table: "extra" },
    ]);
  });

  test("SQLite's own tables, such as the statistics ANALYZE writes, are no violation", () => {
    expect(corruptedNotes(`INSERT INTO notes (title) VALUES ('a')`, `ANALYZE`)).toEqual([]);
  });

  test("a missing SQL table", () => {
    expect(corruptedNotes(`DROP TABLE notes`)).toEqual([
      { invariant: "physicalSchema", problem: "missingTable", table: "notes" },
    ]);
  });

  test("a missing Column", () => {
    expect(corruptedNotes(`ALTER TABLE notes DROP COLUMN title`)).toEqual([
      { invariant: "physicalSchema", problem: "missingColumn", table: "notes", column: "title" },
    ]);
  });

  test("an extra Column", () => {
    expect(corruptedNotes(`ALTER TABLE notes ADD COLUMN extra`)).toEqual([
      { invariant: "physicalSchema", problem: "extraColumn", table: "notes", column: "extra" },
    ]);
  });

  test("a table without id", () => {
    expect(corruptedNotes(`DROP TABLE notes`, `CREATE TABLE notes (title, body)`)).toEqual([
      { invariant: "physicalSchema", problem: "missingColumn", table: "notes", column: "id" },
    ]);
  });

  test("a Column with a declared type", () => {
    expect(
      corruptedNotes(
        `ALTER TABLE notes DROP COLUMN body`,
        `ALTER TABLE notes ADD COLUMN body TEXT`,
      ),
    ).toEqual([
      {
        invariant: "physicalSchema",
        problem: "declaredType",
        table: "notes",
        column: "body",
        declaredType: "TEXT",
      },
    ]);
  });

  test("a renamed table", () => {
    expect(corruptedNotes(`ALTER TABLE notes RENAME TO renamed`)).toEqual([
      { invariant: "physicalSchema", problem: "missingTable", table: "notes" },
      { invariant: "physicalSchema", problem: "extraTable", table: "renamed" },
    ]);
  });

  test("a Column holding a wrong storage class", () => {
    const { result, violations } = corrupt(`INSERT INTO notes (title, body) VALUES ('a', 1)`);

    expect(violations).toEqual<unknown>([
      {
        invariant: "storageClass",
        tableId: result.tableId,
        fieldId: result.fieldIds[1],
        expected: "text",
        found: ["integer"],
      },
    ]);
  });

  test("a missing soft-deleted table", () => {
    const { violations } = corruptAfter(
      (doc, { tableId }) => doc.apply({ type: "deleteTable", tableId }),
      `DROP TABLE _table_1`,
    );

    expect(violations).toEqual([
      { invariant: "physicalSchema", problem: "missingTable", table: "_table_1" },
    ]);
  });

  test("a missing soft-deleted Column", () => {
    const { violations } = corruptAfter((doc, { fieldIds: [title] }) => {
      if (title !== undefined) doc.apply({ type: "deleteField", fieldId: title });
    }, `ALTER TABLE notes DROP COLUMN _field_1`);

    expect(violations).toEqual([
      { invariant: "physicalSchema", problem: "missingColumn", table: "notes", column: "_field_1" },
    ]);
  });

  test("a soft-deleted table left under its Name", () => {
    const { violations } = corruptAfter(
      (doc, { tableId }) => doc.apply({ type: "deleteTable", tableId }),
      `ALTER TABLE _table_1 RENAME TO notes`,
    );

    expect(violations).toEqual([
      { invariant: "physicalSchema", problem: "missingTable", table: "_table_1" },
      { invariant: "physicalSchema", problem: "extraTable", table: "notes" },
    ]);
  });
});
