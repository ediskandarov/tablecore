import { describe, expect, test } from "bun:test";

import type { Violation } from "@tablecore/engine";

import { corruptDocument, notesTable } from "./support.ts";

const corruptedNotes = (...corruption: string[]): Violation[] =>
  corruptDocument(notesTable, corruption).violations;

describe("checkInvariants() detects a physical schema that drifted from Metadata", () => {
  test("an extra user table", () => {
    expect(corruptedNotes(`CREATE TABLE extra (x)`)).toEqual([
      { invariant: "physicalSchema", problem: "extraTable", table: "extra" },
    ]);
  });

  test("SQLite's own tables, such as the statistics ANALYZE writes, are no violation", () => {
    const { violations } = corruptDocument(notesTable, [`ANALYZE`], (doc, { tableId }) =>
      doc.table(tableId).apply({ type: "createRecord", values: { title: "a" } }),
    );

    expect(violations).toEqual([]);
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
    expect(
      corruptedNotes(
        `DROP TABLE notes`,
        `CREATE TABLE notes (version, created_at, updated_at, title, body)`,
      ),
    ).toEqual([
      { invariant: "physicalSchema", problem: "missingColumn", table: "notes", column: "id" },
    ]);
  });

  test("a table without version", () => {
    expect(corruptedNotes(`ALTER TABLE notes DROP COLUMN version`)).toEqual([
      { invariant: "physicalSchema", problem: "missingColumn", table: "notes", column: "version" },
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
    const { result, violations } = corruptDocument(
      notesTable,
      [`UPDATE notes SET body = 1`],
      (doc, { tableId }) =>
        doc.table(tableId).apply({ type: "createRecord", values: { title: "a" } }),
    );

    expect(violations).toEqual<unknown>([
      {
        invariant: "storageClass",
        tableId: result.tableId,
        fieldId: result.fieldIds[1],
        expected: "text",
        found: ["integer"],
      },
      {
        invariant: "recordConformance",
        tableId: result.tableId,
        recordId: 1,
        issues: [expect.objectContaining({ code: "invalid_type", path: ["body"] })],
      },
    ]);
  });

  test("a missing soft-deleted table", () => {
    const { violations } = corruptDocument(
      notesTable,
      [`DROP TABLE _table_1`],
      (doc, { tableId }) => doc.apply({ type: "deleteTable", tableId }),
    );

    expect(violations).toEqual([
      { invariant: "physicalSchema", problem: "missingTable", table: "_table_1" },
    ]);
  });

  test("a missing soft-deleted Column", () => {
    const { violations } = corruptDocument(
      notesTable,
      [`ALTER TABLE notes DROP COLUMN _field_1`],
      (doc, { fieldIds: [title] }) => {
        if (title !== undefined) doc.apply({ type: "deleteField", fieldId: title });
      },
    );

    expect(violations).toEqual([
      { invariant: "physicalSchema", problem: "missingColumn", table: "notes", column: "_field_1" },
    ]);
  });

  test("a soft-deleted table left under its Name", () => {
    const { violations } = corruptDocument(
      notesTable,
      [`ALTER TABLE _table_1 RENAME TO notes`],
      (doc, { tableId }) => doc.apply({ type: "deleteTable", tableId }),
    );

    expect(violations).toEqual([
      { invariant: "physicalSchema", problem: "missingTable", table: "_table_1" },
      { invariant: "physicalSchema", problem: "extraTable", table: "notes" },
    ]);
  });
});
