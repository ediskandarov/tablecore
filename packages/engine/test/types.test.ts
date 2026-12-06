import { describe, expectTypeOf, test } from "bun:test";

import { openDocument, type Table } from "@tablecore/engine";
import {
  type CalendarDate,
  type Email,
  type FieldId,
  type Name,
  name,
  type RecordId,
  recordId,
  type Revision,
  revision,
  type Seq,
  type TableId,
  tableId,
  type Timestamp,
  timestamp,
  type Url,
  type Version,
} from "@tablecore/schema";

import { openSqlite, quote, sql } from "../src/sqlite.ts";
import { withNotes } from "./support.ts";

const tasksTable = {
  type: "createTable",
  name: "tasks",
  label: "Tasks",
  fields: [
    { name: "title", label: "Title", fieldType: "text" },
    { name: "estimate", label: "Estimate", fieldType: "number" },
    { name: "done", label: "Done", fieldType: "checkbox" },
    { name: "due", label: "Due", fieldType: "date" },
  ],
} as const;

const compileOnly = (_check: () => void) => {};

describe("end-to-end types", () => {
  test("a created Table carries its Fields' types into writes and reads", () => {
    const doc = openDocument(":memory:");
    try {
      const { result } = doc.apply(tasksTable);
      expectTypeOf(result.fieldIds).toEqualTypeOf<FieldId[]>();
      expectTypeOf(result.tableId).toExtend<TableId>();

      const table = doc.table(result.tableId);
      const created = table.apply({
        type: "createRecord",
        values: { title: "a", estimate: 1, done: false, due: "2026-01-01" },
      });
      expectTypeOf(created.result).toEqualTypeOf<{ recordId: RecordId; version: Version }>();

      expectTypeOf(table.read(created.result.recordId)).toEqualTypeOf<{
        id: RecordId;
        version: Version;
        created_at: Timestamp;
        updated_at: Timestamp;
        title: string | null;
        estimate: number | null;
        done: boolean | null;
        due: CalendarDate | null;
      }>();

      compileOnly(() => {
        // @ts-expect-error a number Field does not take text
        table.apply({ type: "createRecord", values: { estimate: "1" } });
        // @ts-expect-error an unknown Field Name does not compile
        table.apply({ type: "createRecord", values: { titel: "a" } });
        const { version } = created.result;
        // @ts-expect-error updateRecord requires a RecordId, not a plain number
        table.apply({ type: "updateRecord", recordId: 1, expectedVersion: version, values: {} });
      });
    } finally {
      doc.close();
    }
  });

  test("url, email and date Values are written as plain strings and read as Url, Email and CalendarDate", () => {
    const doc = openDocument(":memory:");
    try {
      const { result } = doc.apply({
        type: "createTable",
        name: "contacts",
        label: "Contacts",
        fields: [
          { name: "site", label: "Site", fieldType: "url" },
          { name: "mail", label: "Mail", fieldType: "email" },
          { name: "born", label: "Born", fieldType: "date" },
        ],
      });
      const table = doc.table(result.tableId);
      const site: string = "https://example.com";
      const mail: string = "someone@example.com";
      const born: string = "2000-01-01";

      const created = table.apply({ type: "createRecord", values: { site, mail, born } });
      table.apply({
        type: "updateRecord",
        recordId: created.result.recordId,
        expectedVersion: created.result.version,
        values: { site, mail, born },
      });
      const record = table.read(created.result.recordId);
      expectTypeOf(record.site).toEqualTypeOf<Url | null>();
      expectTypeOf(record.mail).toEqualTypeOf<Email | null>();
      expectTypeOf(record.born).toEqualTypeOf<CalendarDate | null>();

      const values = table.recordSchema().shape;
      expectTypeOf(values.site.parse(site)).toEqualTypeOf<Url | null>();
      expectTypeOf(values.mail.parse(mail)).toEqualTypeOf<Email | null>();
      expectTypeOf(values.born.parse(born)).toEqualTypeOf<CalendarDate | null>();
      expectTypeOf<Url>().toExtend<string>();
      expectTypeOf<Email>().not.toExtend<Url>();
      expectTypeOf<Url>().not.toExtend<CalendarDate>();

      const sendTo = (address: Email) => address;
      const visit = (link: Url) => link;
      compileOnly(() => {
        // @ts-expect-error a plain string is not an Email
        sendTo(mail);
        // @ts-expect-error a plain string is not a Url
        visit(site);
        // @ts-expect-error an Email is not a Url
        if (record.mail !== null) visit(record.mail);
        // @ts-expect-error a url Field does not take a number
        table.apply({ type: "createRecord", values: { site: 1 } });
      });
      if (record.mail !== null) sendTo(record.mail);
      if (record.site !== null) visit(record.site);
    } finally {
      doc.close();
    }
  });

  test("a Link Value is a list of RecordIds on write and on read", () => {
    withNotes((notes, doc) => {
      const [described] = doc.schema().tables;
      if (described === undefined) throw new Error("the notes Table is described");
      const note = notes.apply({ type: "createRecord", values: {} }).result.recordId;
      const { result } = doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [{ name: "notes", label: "Notes", fieldType: "link", targetTableId: described.id }],
      });
      const tasks = doc.table(result.tableId);

      const created = tasks.apply({ type: "createRecord", values: { notes: [note] } });
      tasks.apply({ type: "createRecord", values: { notes: null } });
      expectTypeOf(tasks.read(created.result.recordId)).toEqualTypeOf<{
        id: RecordId;
        version: Version;
        created_at: Timestamp;
        updated_at: Timestamp;
        notes: RecordId[];
      }>();
      expectTypeOf(tasks.recordSchema().shape.notes.parse(null)).toEqualTypeOf<RecordId[]>();
      expectTypeOf(
        doc.apply({
          type: "addField",
          tableId: result.tableId,
          name: "parent",
          label: "Parent",
          fieldType: "link",
          targetTableId: result.tableId,
        }).result,
      ).toEqualTypeOf<{ fieldId: FieldId }>();

      compileOnly(() => {
        // @ts-expect-error a plain number is not a RecordId
        tasks.apply({ type: "createRecord", values: { notes: [1] } });
        // @ts-expect-error a Link Value is a list, not a single id
        tasks.apply({ type: "createRecord", values: { notes: note } });
        const untargeted = { name: "notes", label: "Notes", fieldType: "link" } as const;
        // @ts-expect-error a Link Field requires its targetTableId
        doc.apply({ type: "createTable", name: "other", label: "Other", fields: [untargeted] });
        const link = { ...untargeted, type: "addField", tableId: described.id } as const;
        // @ts-expect-error a Link Field requires its targetTableId
        doc.apply(link);
        // @ts-expect-error a plain number is not a TableId
        doc.apply({ ...link, targetTableId: 1 });
        // @ts-expect-error only a Link Field has a targetTableId
        doc.apply({ ...link, fieldType: "text", targetTableId: described.id });
      });
    });
  });

  test("ids and Names are branded; a plain value must be parsed first", () => {
    withNotes((table, doc) => {
      compileOnly(() => {
        // @ts-expect-error a plain number is not a TableId
        doc.table(1);
        // @ts-expect-error a plain number is not a RecordId
        table.read(1);
      });

      expectTypeOf(tableId.parse(1)).toExtend<TableId>();
      expectTypeOf(recordId.parse(1)).toEqualTypeOf<RecordId>();
      expectTypeOf(doc.schema().tables[0]?.name).toEqualTypeOf<Name | undefined>();
      expectTypeOf<RecordId>().not.toExtend<TableId>();
    });
  });

  test("a Table opened by an id from schema() has its Fields typed by Name only", () => {
    withNotes((notes, doc) => {
      const { result } = notes.apply({ type: "createRecord", values: { title: "a" } });
      const [described] = doc.schema().tables;
      if (described === undefined) throw new Error("the notes Table is described");

      const record = doc.table(described.id).read(result.recordId);
      expectTypeOf(record.id).toEqualTypeOf<RecordId>();
      expectTypeOf(record["anything"]).toEqualTypeOf<
        string | number | boolean | RecordId[] | CalendarDate | Url | Email | null | undefined
      >();
    });
  });

  test("addField takes a branded TableId and returns the new FieldId", () => {
    withNotes((_, doc) => {
      const [described] = doc.schema().tables;
      if (described === undefined) throw new Error("the notes Table is described");
      const op = {
        type: "addField",
        tableId: described.id,
        name: "due",
        label: "Due",
        fieldType: "date",
      } as const;

      expectTypeOf(doc.apply(op)).toEqualTypeOf<{
        seq: Seq;
        revision: Revision;
        result: { fieldId: FieldId };
      }>();

      compileOnly(() => {
        // @ts-expect-error a plain number is not a TableId
        doc.apply({ ...op, tableId: 1 });
        // @ts-expect-error addField takes one Field, not a list
        doc.apply({ ...op, fields: [] });
        // @ts-expect-error a Field type must be one the engine knows
        doc.apply({ ...op, fieldType: "phone" });
        // @ts-expect-error addField requires a Label
        doc.apply({ type: "addField", tableId: described.id, name: "due", fieldType: "date" });
      });
    });
  });

  test("renameTable and renameField take branded ids and an optional Name and Label", () => {
    withNotes((_, doc) => {
      const [described] = doc.schema().tables;
      const title = described?.fields[0];
      if (described === undefined || title === undefined) {
        throw new Error("the notes Table and its title Field are described");
      }

      expectTypeOf(
        doc.apply({ type: "renameTable", tableId: described.id, label: "Memos" }),
      ).toEqualTypeOf<{ seq: Seq; revision: Revision; result: Record<string, never> }>();
      expectTypeOf(
        doc.apply({ type: "renameField", fieldId: title.id, name: "headline" }),
      ).toEqualTypeOf<{ seq: Seq; revision: Revision; result: Record<string, never> }>();

      compileOnly(() => {
        // @ts-expect-error a plain number is not a TableId
        doc.apply({ type: "renameTable", tableId: 1, name: "memos" });
        // @ts-expect-error a plain number is not a FieldId
        doc.apply({ type: "renameField", fieldId: 1, name: "headline" });
        // @ts-expect-error a FieldId is not a TableId
        doc.apply({ type: "renameTable", tableId: title.id, name: "memos" });
        // @ts-expect-error renameField takes a fieldId, not a tableId
        doc.apply({ type: "renameField", tableId: described.id, name: "headline" });
        // @ts-expect-error a rename does not change the Field type
        doc.apply({ type: "renameField", fieldId: title.id, fieldType: "number" });
      });
    });
  });

  test("deleteTable and deleteField take branded ids and return an empty result", () => {
    withNotes((_, doc) => {
      const [described] = doc.schema().tables;
      const [field] = described?.fields ?? [];
      if (described === undefined || field === undefined) throw new Error("notes is described");

      expectTypeOf(doc.apply({ type: "deleteField", fieldId: field.id })).toEqualTypeOf<{
        seq: Seq;
        revision: Revision;
        result: Record<string, never>;
      }>();
      expectTypeOf(doc.apply({ type: "deleteTable", tableId: described.id })).toEqualTypeOf<{
        seq: Seq;
        revision: Revision;
        result: Record<string, never>;
      }>();

      compileOnly(() => {
        // @ts-expect-error a plain number is not a TableId
        doc.apply({ type: "deleteTable", tableId: 1 });
        // @ts-expect-error a plain number is not a FieldId
        doc.apply({ type: "deleteField", fieldId: 1 });
        // @ts-expect-error a FieldId is not a TableId
        doc.apply({ type: "deleteTable", tableId: field.id });
        // @ts-expect-error a TableId is not a FieldId
        doc.apply({ type: "deleteField", fieldId: described.id });
        // @ts-expect-error deleteTable takes nothing but the tableId
        doc.apply({ type: "deleteTable", tableId: described.id, name: "notes" });
        // @ts-expect-error deleteField requires a fieldId
        doc.apply({ type: "deleteField" });
      });
    });
  });

  test("a batch returns a tuple of its Operations' results", () => {
    withNotes((table, doc) => {
      const [described] = doc.schema().tables;
      if (described === undefined) throw new Error("notes is described");

      const { result } = doc.apply({
        type: "batch",
        operations: [
          tasksTable,
          { type: "addField", tableId: described.id, name: "due", label: "Due", fieldType: "date" },
          { type: "renameTable", tableId: described.id, label: "Notes" },
        ],
      });
      expectTypeOf(result[0].fieldIds).toEqualTypeOf<FieldId[]>();
      expectTypeOf(result[1]).toEqualTypeOf<{ fieldId: FieldId }>();
      expectTypeOf(result[2]).toEqualTypeOf<Record<string, never>>();
      expectTypeOf(doc.table(result[0].tableId)).toEqualTypeOf<Table<typeof tasksTable.fields>>();

      const existing = table.apply({ type: "createRecord", values: {} }).result;
      const created = table.apply({
        type: "batch",
        operations: [
          { type: "createRecord", values: { title: "a" } },
          {
            type: "updateRecord",
            recordId: existing.recordId,
            expectedVersion: existing.version,
            values: { body: null },
          },
        ],
      });
      expectTypeOf(created.result).toEqualTypeOf<
        [{ recordId: RecordId; version: Version }, { version: Version }]
      >();

      compileOnly(() => {
        const nested = { type: "batch", operations: [] } as const;
        const createRecord = { type: "createRecord", values: {} } as const;
        const deleteNotes = { type: "deleteTable", tableId: described.id } as const;
        const numericTitle = { type: "createRecord", values: { title: 1 } } as const;
        // @ts-expect-error a batch holds at least one Operation
        doc.apply({ type: "batch", operations: [] });
        // @ts-expect-error a batch holds no batch
        doc.apply({ type: "batch", operations: [nested] });
        // @ts-expect-error a schema batch holds no Record Operation
        doc.apply({ type: "batch", operations: [createRecord] });
        // @ts-expect-error a Record batch holds no schema Operation
        table.apply({ type: "batch", operations: [deleteNotes] });
        // @ts-expect-error a Record batch checks Values against the Table's Fields
        table.apply({ type: "batch", operations: [numericTitle] });
      });
    });
  });

  test("every apply returns a branded seq, and undo takes one back", () => {
    withNotes((table, doc) => {
      const created = table.apply({ type: "createRecord", values: {} });
      expectTypeOf(created.seq).toEqualTypeOf<Seq>();
      expectTypeOf(
        table.apply({ type: "batch", operations: [{ type: "createRecord", values: {} }] }).seq,
      ).toEqualTypeOf<Seq>();

      expectTypeOf(doc.apply({ type: "undo", seq: created.seq })).toEqualTypeOf<{
        seq: Seq;
        revision: Revision;
        result: Record<string, never>;
      }>();
      expectTypeOf(doc.prune({ keepLast: 0 })).toEqualTypeOf<void>();

      compileOnly(() => {
        // @ts-expect-error a plain number is not a Seq
        doc.apply({ type: "undo", seq: 1 });
        // @ts-expect-error a RecordId is not a Seq
        doc.apply({ type: "undo", seq: created.result.recordId });
        // @ts-expect-error undo goes through the Document, not a Table
        table.apply({ type: "undo", seq: created.seq });
        // @ts-expect-error undo takes nothing but the seq
        doc.apply({ type: "undo", seq: created.seq, tableId: 1 });
        // @ts-expect-error an undo inside a batch is not allowed
        doc.apply({ type: "batch", operations: [{ type: "undo", seq: created.seq }] });
        // @ts-expect-error prune takes how many entries to keep
        doc.prune({ seq: created.seq });
      });
    });
  });

  test("updateRecord requires the Version it was based on, and returns the new one", () => {
    withNotes((table) => {
      const created = table.apply({ type: "createRecord", values: {} });
      const { recordId, version } = created.result;

      expectTypeOf(
        table.apply({ type: "updateRecord", recordId, expectedVersion: version, values: {} }),
      ).toEqualTypeOf<{ seq: Seq; result: { version: Version } }>();
      expectTypeOf(table.read(recordId).version).toEqualTypeOf<Version>();
      expectTypeOf(table.recordSchema().shape.version.parse(1)).toEqualTypeOf<Version>();

      compileOnly(() => {
        // @ts-expect-error updateRecord requires an expectedVersion
        table.apply({ type: "updateRecord", recordId, values: {} });
        // @ts-expect-error a plain number is not a Version
        table.apply({ type: "updateRecord", recordId, expectedVersion: 1, values: {} });
        // @ts-expect-error a seq is not a Version
        table.apply({ type: "updateRecord", recordId, expectedVersion: created.seq, values: {} });
        // @ts-expect-error a RecordId is not a Version
        table.apply({ type: "updateRecord", recordId, expectedVersion: recordId, values: {} });
        // @ts-expect-error createRecord takes no expectedVersion
        table.apply({ type: "createRecord", expectedVersion: version, values: {} });
        // @ts-expect-error a write never takes version in values
        table.apply({ type: "createRecord", values: { version } });
      });
    });
  });

  test("a Record reads created_at and updated_at as Timestamps, which no write takes", () => {
    withNotes((table) => {
      const created = table.apply({ type: "createRecord", values: {} });
      const { recordId, version } = created.result;
      const { created_at, updated_at } = table.read(recordId);
      const update = { type: "updateRecord", recordId, expectedVersion: version } as const;

      expectTypeOf(created_at).toEqualTypeOf<Timestamp>();
      expectTypeOf(updated_at).toEqualTypeOf<Timestamp>();
      expectTypeOf(
        table.recordSchema().shape.created_at.parse(created_at),
      ).toEqualTypeOf<Timestamp>();
      expectTypeOf(
        table.recordSchema().shape.updated_at.parse(updated_at),
      ).toEqualTypeOf<Timestamp>();
      expectTypeOf(timestamp.parse(created_at)).toEqualTypeOf<Timestamp>();

      compileOnly(() => {
        // @ts-expect-error a plain string is not a Timestamp
        const plain: Timestamp = "2026-01-01T00:00:00.000Z";
        expectTypeOf(plain).toEqualTypeOf<Timestamp>();
        // @ts-expect-error a write never takes created_at in values
        table.apply({ type: "createRecord", values: { created_at } });
        // @ts-expect-error a write never takes updated_at in values
        table.apply({ ...update, values: { updated_at } });
        // @ts-expect-error createRecord takes no created_at next to its values
        table.apply({ type: "createRecord", values: {}, created_at });
        // @ts-expect-error updateRecord takes no updated_at next to its values
        table.apply({ ...update, values: {}, updated_at });
        // @ts-expect-error the clock reads milliseconds, not a Timestamp
        openDocument(":memory:", { clock: () => created_at });
      });
    });
  });

  test("schema() and every doc.apply carry the Revision, which any apply can expect", () => {
    withNotes((table, doc) => {
      const { revision: current, tables } = doc.schema();
      expectTypeOf(current).toEqualTypeOf<Revision>();
      const [described] = tables;
      if (described === undefined) throw new Error("notes is described");

      const renamed = doc.apply(
        { type: "renameTable", tableId: described.id, label: "Memos" },
        { expectedRevision: current },
      );
      expectTypeOf(renamed.revision).toEqualTypeOf<Revision>();
      const created = table.apply(
        { type: "createRecord", values: {} },
        { expectedRevision: renamed.revision },
      );
      expectTypeOf(created).toEqualTypeOf<{
        seq: Seq;
        result: { recordId: RecordId; version: Version };
      }>();
      doc.apply({ type: "undo", seq: created.seq }, { expectedRevision: renamed.revision });
      doc.apply(
        { type: "batch", operations: [{ type: "deleteTable", tableId: described.id }] },
        { expectedRevision: revision.parse(2) },
      );

      const remove = { type: "deleteTable", tableId: described.id } as const;
      compileOnly(() => {
        // @ts-expect-error a plain number is not a Revision
        doc.apply(remove, { expectedRevision: 2 });
        // @ts-expect-error a plain number is not a Revision
        table.apply({ type: "createRecord", values: {} }, { expectedRevision: 2 });
        // @ts-expect-error a seq is not a Revision
        doc.apply({ type: "undo", seq: created.seq }, { expectedRevision: created.seq });
        // @ts-expect-error apply options take nothing but expectedRevision
        doc.apply(remove, { expectedRevision: current, force: true });
      });
    });
  });
});

describe("SQL statements", () => {
  test("are built only by the sql tag from constant text, quoted identifiers and placeholders", () => {
    const db = openSqlite(":memory:");
    try {
      const notes = name.parse("notes");
      const title = name.parse("title");
      db.run(
        sql`CREATE TABLE ${quote(notes)} (${quote("id")} INTEGER PRIMARY KEY, ${quote(title)})`,
      );
      db.run(sql`INSERT INTO ${quote(notes)} (${quote(title)}) VALUES (?)`, [
        "x'); DROP TABLE notes; --",
      ]);
      expectTypeOf(db.all(sql`SELECT ${quote("_tables")} FROM ${quote(notes)}`)).toBeArray();

      const label = "x'); DROP TABLE notes; --";
      compileOnly(() => {
        // @ts-expect-error the adapter takes no plain string
        db.run(`DELETE FROM ${notes}`);
        // @ts-expect-error the adapter takes no plain string
        db.all("SELECT 1");
        // @ts-expect-error a look-alike object is not a statement
        db.run({ text: "DELETE FROM notes" });
        // @ts-expect-error a look-alike object is not a fragment
        db.run(sql`DELETE FROM ${{ text: "notes" }}`);
        // @ts-expect-error a plain string is not an identifier or a fragment
        db.run(sql`UPDATE ${quote(notes)} SET ${quote(title)} = '${label}'`);
        // @ts-expect-error a Value is never interpolated
        db.run(sql`DELETE FROM ${quote(notes)} WHERE ${quote("id")} = ${1}`);
        // @ts-expect-error only a Name or an Engine name is quoted
        quote("Not a Name");
        // @ts-expect-error a quoted identifier is not a Name
        quote(quote(notes));
      });
    } finally {
      db.close();
    }
  });
});
