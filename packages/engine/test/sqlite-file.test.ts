import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { copyFileSync } from "node:fs";

import { openDocument } from "@tablecore/engine";
import { type FieldMetadata, recordId, type TableMetadata } from "@tablecore/schema";
import { z } from "zod";

import { testClock, withTempFile } from "./support.ts";

const projectsTable = {
  type: "createTable",
  name: "projects",
  label: "Projects",
  fields: [{ name: "title", label: "Title", fieldType: "text" }],
} as const;

const row = z.record(z.string(), z.unknown());

const rowsOf = (raw: Database, query: string, ...params: (string | number)[]) =>
  z.array(row).parse(raw.query(query).all(...params));

const storedFormOf = (field: FieldMetadata, value: unknown) =>
  field.fieldType === "checkbox" && typeof value === "boolean" ? (value ? 1 : 0) : value;

const readBySqlite = (raw: Database, field: FieldMetadata, stored: Record<string, unknown>) =>
  field.fieldType === "link"
    ? rowsOf(
        raw,
        `SELECT target_id FROM "_link_${field.id}" WHERE record_id = ? ORDER BY position`,
        z.number().parse(stored["id"]),
      ).map((link) => link["target_id"])
    : stored[field.name];

const engineColumns = ["id", "version", "created_at", "updated_at"];

describe("a Document the engine wrote is a valid SQLite file", () => {
  test("SQLite opens it read-only, and a copy of the file alone, finds them intact and reads the same Records and Metadata", async () => {
    await withTempFile(async (path) => {
      const doc = await openDocument(path, { clock: testClock });
      const projects = (await doc.apply(projectsTable)).result.tableId;
      const tasks = (
        await doc.apply({
          type: "createTable",
          name: "tasks",
          label: "Tasks",
          fields: [
            { name: "title", label: "Title", fieldType: "text" },
            { name: "estimate", label: "Estimate", fieldType: "number" },
            { name: "done", label: "Done", fieldType: "checkbox" },
            { name: "due", label: "Due", fieldType: "date" },
            { name: "site", label: "Site", fieldType: "url" },
            { name: "mail", label: "Mail", fieldType: "email" },
            { name: "projects", label: "Projects", fieldType: "link", targetTableId: projects },
          ],
        })
      ).result.tableId;
      const projectsHandle = await doc.table(projects);
      const tasksHandle = await doc.table(tasks);
      const first = (await projectsHandle.apply({ type: "createRecord", values: { title: "a" } }))
        .result.recordId;
      const second = (await projectsHandle.apply({ type: "createRecord", values: { title: "b" } }))
        .result.recordId;
      await tasksHandle.apply({
        type: "batch",
        operations: [
          {
            type: "createRecord",
            values: {
              title: "été \u{1f600}",
              estimate: 1.5,
              done: true,
              due: "2024-02-29",
              site: "https://bücher.de/",
              mail: "someone@example.com",
              projects: [second, first],
            },
          },
          { type: "createRecord", values: { estimate: -9007199254740991, done: false } },
          { type: "createRecord", values: {} },
        ],
      });
      const { result: pruned } = await doc.apply({
        type: "addField",
        tableId: tasks,
        name: "pruned",
        label: "Pruned",
        fieldType: "text",
      });
      await doc.apply({ type: "deleteField", fieldId: pruned.fieldId });
      for (const label of ["One", "Two", "Three"]) {
        await doc.apply({ type: "renameTable", tableId: projects, label });
      }
      const { result: kept } = await doc.apply({
        type: "addField",
        tableId: tasks,
        name: "kept",
        label: "Kept",
        fieldType: "number",
      });
      await doc.apply({ type: "deleteField", fieldId: kept.fieldId });
      await doc.prune({ keepLast: 2 });

      const schema = await doc.schema();
      const records = {
        projects: [await projectsHandle.read(first), await projectsHandle.read(second)],
        tasks: [
          await tasksHandle.read(recordId.parse(1)),
          await tasksHandle.read(recordId.parse(2)),
          await tasksHandle.read(recordId.parse(3)),
        ],
      };
      expect(await doc.checkInvariants()).toEqual([]);
      await doc.close();

      const expectReadsTheSame = (raw: Database) => {
        expect(raw.query("PRAGMA integrity_check").all()).toEqual([{ integrity_check: "ok" }]);
        expect(
          rowsOf(raw, `SELECT id, name, label FROM "_tables" WHERE deleted_seq IS NULL`),
        ).toEqual(schema.tables.map(({ id, name, label }) => ({ id, name, label })));
        expect(
          rowsOf(
            raw,
            `SELECT id, table_id AS tableId, name, label, field_type AS fieldType FROM "_fields"
            WHERE deleted_seq IS NULL ORDER BY table_id, id`,
          ),
        ).toEqual(
          schema.tables.flatMap((table: TableMetadata) =>
            table.fields.map(({ id, name, label, fieldType }) => ({
              id,
              tableId: table.id,
              name,
              label,
              fieldType,
            })),
          ),
        );
        expect(rowsOf(raw, `SELECT name FROM "_fields" WHERE deleted_seq IS NOT NULL`)).toEqual([
          { name: "kept" },
        ]);

        for (const table of schema.tables) {
          const read = (table.id === projects ? records.projects : records.tasks).map((record) =>
            row.parse(record),
          );
          const stored = rowsOf(raw, `SELECT * FROM "${table.name}" ORDER BY id`);
          expect(stored.map((record) => Object.keys(record))).toEqual(
            stored.map(() => [
              ...engineColumns,
              ...table.fields
                .filter(({ fieldType }) => fieldType !== "link")
                .map(({ name }) => name),
              ...(table.id === tasks ? [`_field_${kept.fieldId}`] : []),
            ]),
          );
          expect(
            stored.map((record) => [
              ...engineColumns.map((column) => record[column]),
              ...table.fields.map((field) => readBySqlite(raw, field, record)),
            ]),
          ).toEqual(
            read.map((record) => [
              ...engineColumns.map((column) => record[column]),
              ...table.fields.map((field) => storedFormOf(field, record[field.name])),
            ]),
          );
        }
      };

      const inPlace = new Database(path, { readonly: true });
      try {
        expectReadsTheSame(inPlace);
      } finally {
        inPlace.close();
      }

      await withTempFile((copy) => {
        copyFileSync(path, copy);
        const alone = new Database(copy);
        try {
          expectReadsTheSame(alone);
        } finally {
          alone.close();
        }
      });
    });
  });
});
