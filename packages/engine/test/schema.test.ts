import { describe, expect, test } from "bun:test";

import { openDocument } from "@tablecore/engine";
import { revision } from "@tablecore/schema";
import { ZodError } from "zod";

import { notesTable, withNotes } from "./support.ts";

const issuePaths = (attempt: () => unknown) => {
  try {
    attempt();
  } catch (error) {
    if (error instanceof ZodError) return error.issues.map((issue) => issue.path);
    throw error;
  }
  throw new Error("expected a ZodError");
};

describe("schema", () => {
  test("schema() describes a created Table and its Fields by id", () => {
    const doc = openDocument(":memory:");
    const { result } = doc.apply(notesTable);

    const { tables } = doc.schema();

    expect(tables.map(({ id, name, label }) => ({ id, name, label }))).toEqual<unknown>([
      { id: result.tableId, name: "notes", label: "Notes" },
    ]);
    expect(tables.flatMap(({ fields }) => fields.map(({ id }) => id))).toEqual(result.fieldIds);
    expect(
      tables.flatMap(({ fields }) =>
        fields.map(({ name, label, fieldType }) => ({ name, label, fieldType })),
      ),
    ).toEqual<unknown>([...notesTable.fields]);
    expect(doc.checkInvariants()).toEqual([]);
    doc.close();
  });

  test("recordSchema() validates what read returns and is strict", () => {
    withNotes((table) => {
      const { result } = table.apply({ type: "createRecord", values: { title: "a" } });
      const schema = table.recordSchema();

      expect(schema.parse(table.read(result.recordId))).toEqual(table.read(result.recordId));
      expect(schema.safeParse({ id: 1, title: "a", body: null, extra: 1 }).success).toBe(false);
      expect(schema.omit({ id: true }).partial().safeParse({ title: "\ud800" }).success).toBe(
        false,
      );
      expect(schema.omit({ id: true }).partial().safeParse({ body: "" }).success).toBe(true);
    });
  });

  test("createTable rejects an invalid Name, Label or duplicate Field Name and changes nothing", () => {
    const doc = openDocument(":memory:");
    const field = { name: "title", label: "Title", fieldType: "text" } as const;

    expect(issuePaths(() => doc.apply({ ...notesTable, name: "Notes" }))).toEqual([["name"]]);
    expect(issuePaths(() => doc.apply({ ...notesTable, label: " " }))).toEqual([["label"]]);
    expect(issuePaths(() => doc.apply({ ...notesTable, fields: [field, field] }))).toEqual([
      ["fields", 1, "name"],
    ]);
    expect(doc.schema()).toEqual({ revision: revision.parse(0), tables: [] });
    doc.close();
  });

  test("createTable rejects a Name already used by another Table", () => {
    withNotes((_, doc) => {
      const before = doc.schema();

      expect(issuePaths(() => doc.apply({ ...notesTable, label: "Again" }))).toEqual([["name"]]);
      expect(doc.schema()).toEqual(before);
    });
  });
});
