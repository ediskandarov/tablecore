import { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Document, openDocument, type Table } from "@tablecore/engine";
import type { CreateTableInput, CreateTableResult, FieldInput } from "@tablecore/schema";
import fc from "fast-check";

export const notesTable = {
  type: "createTable",
  name: "notes",
  label: "Notes",
  fields: [
    { name: "title", label: "Title", fieldType: "text" },
    { name: "body", label: "Body", fieldType: "text" },
  ],
} as const satisfies CreateTableInput;

export const withTable = <const F extends readonly FieldInput[]>(
  op: CreateTableInput<F>,
  run: (table: Table<F>, doc: Document) => void,
) => {
  const doc = openDocument(":memory:");
  try {
    const { result } = doc.apply(op);
    run(doc.table(result.tableId), doc);
  } finally {
    doc.close();
  }
};

export const withNotes = (run: (table: Table<typeof notesTable.fields>, doc: Document) => void) =>
  withTable(notesTable, run);

export const corruptDocument = <const F extends readonly FieldInput[]>(
  op: CreateTableInput<F>,
  setup: (doc: Document, result: CreateTableResult<F>) => void,
  ...corruption: string[]
) => {
  const directory = mkdtempSync(join(tmpdir(), "tablecore-"));
  try {
    const path = join(directory, "document.sqlite");

    const created = openDocument(path);
    const { result } = created.apply(op);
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
  } finally {
    rmSync(directory, { recursive: true });
  }
};

export const untyped = (target: { apply(op: unknown): unknown }) => target;

const anyCodePoints = fc.string({ unit: "binary" });

export const wellFormedText = fc.oneof(
  anyCodePoints,
  fc.constantFrom("", " ", "\t\n\r ", " 　", "é", "Å", "\u{1f600}"),
  fc.string({ unit: fc.constantFrom(" ", "\t", "\n", " ", "　") }),
);

export const textWithLoneSurrogate = fc
  .tuple(anyCodePoints, fc.integer({ min: 0xd800, max: 0xdfff }), anyCodePoints)
  .map(([before, unit, after]) => before + String.fromCharCode(unit) + after);

export const nonString = fc
  .anything({ withBigInt: true, withDate: true, withMap: true, withSet: true })
  .filter((value) => typeof value !== "string" && value !== null && value !== undefined);
