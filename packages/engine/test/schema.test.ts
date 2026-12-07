import { describe, expect, test } from "bun:test";

import { openDocument } from "@tablecore/engine";
import { revision } from "@tablecore/schema";
import { ZodError } from "zod";

import { notesTable, rejectionOf, tableNameTaken, takenOf, withNotes } from "./support.ts";

const issuePaths = async (attempt: () => Promise<unknown>) => {
  try {
    await attempt();
  } catch (error) {
    if (error instanceof ZodError) return error.issues.map((issue) => issue.path);
    throw error;
  }
  throw new Error("expected a ZodError");
};

describe("schema", () => {
  test("schema() describes a created Table and its Fields by id", async () => {
    const doc = await openDocument(":memory:");
    const { result } = await doc.apply(notesTable);

    const { tables } = await doc.schema();

    expect(tables.map(({ id, name, label }) => ({ id, name, label }))).toEqual<unknown>([
      { id: result.tableId, name: "notes", label: "Notes" },
    ]);
    expect(tables.flatMap(({ fields }) => fields.map(({ id }) => id))).toEqual(result.fieldIds);
    expect(
      tables.flatMap(({ fields }) =>
        fields.map(({ name, label, fieldType }) => ({ name, label, fieldType })),
      ),
    ).toEqual<unknown>([...notesTable.fields]);
    expect(await doc.checkInvariants()).toEqual([]);
    await doc.close();
  });

  test("recordSchema() validates what read returns and is strict", async () => {
    await withNotes(async (table) => {
      const { result } = await table.apply({ type: "createRecord", values: { title: "a" } });
      const schema = await table.recordSchema();

      expect(schema.parse(await table.read(result.recordId))).toEqual(
        await table.read(result.recordId),
      );
      expect(schema.safeParse({ id: 1, title: "a", body: null, extra: 1 }).success).toBe(false);
      expect(schema.omit({ id: true }).partial().safeParse({ title: "\ud800" }).success).toBe(
        false,
      );
      expect(schema.omit({ id: true }).partial().safeParse({ body: "" }).success).toBe(true);
    });
  });

  test("createTable rejects an invalid Name, Label or duplicate Field Name and changes nothing", async () => {
    const doc = await openDocument(":memory:");
    const field = { name: "title", label: "Title", fieldType: "text" } as const;

    expect(await issuePaths(() => doc.apply({ ...notesTable, name: "Notes" }))).toEqual([["name"]]);
    expect(await issuePaths(() => doc.apply({ ...notesTable, label: " " }))).toEqual([["label"]]);
    expect(await issuePaths(() => doc.apply({ ...notesTable, fields: [field, field] }))).toEqual([
      ["fields", 1, "name"],
    ]);
    expect(await doc.schema()).toEqual({ revision: revision.parse(0), tables: [] });
    await doc.close();
  });

  test("createTable refuses a Name already used by another Table with a NameTakenError", async () => {
    await withNotes(async (_, doc) => {
      const before = await doc.schema();

      expect(
        takenOf(await rejectionOf(() => doc.apply({ ...notesTable, label: "Again" }))),
      ).toEqual(tableNameTaken("notes"));
      expect(await doc.schema()).toEqual(before);
    });
  });
});
