import { describe, expectTypeOf, test } from "bun:test";

import {
  type Document,
  NameTakenError,
  openDocument,
  type Table,
  type Violation,
} from "@tablecore/engine";
import {
  type AddFieldResult,
  type Applied,
  type CalendarDate,
  type CreateRecordResult,
  type CreateTableResult,
  type DeleteRecordInput,
  type DeleteRecordResult,
  type DocumentSchema,
  type Email,
  type FieldId,
  type Name,
  name,
  type QueryInput,
  type QueryResult,
  querySchemaOf,
  type RecordBatchResult,
  type RecordId,
  recordId,
  type RecordOf,
  type RecordSchema,
  type Revised,
  type Revision,
  revision,
  type Seq,
  type TableId,
  tableId,
  type TakenName,
  type Timestamp,
  timestamp,
  type UndoResult,
  type UpdateRecordResult,
  type Url,
  type Version,
} from "@tablecore/schema";
import type { z } from "zod";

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

const compileOnly = (_check: () => unknown) => {};

describe("end-to-end types", () => {
  test("a created Table carries its Fields' types into writes and reads", async () => {
    const doc = await openDocument(":memory:");
    try {
      const { result } = await doc.apply(tasksTable);
      expectTypeOf(result.fieldIds).toEqualTypeOf<FieldId[]>();
      expectTypeOf(result.tableId).toExtend<TableId>();

      const table = await doc.table(result.tableId);
      const created = await table.apply({
        type: "createRecord",
        values: { title: "a", estimate: 1, done: false, due: "2026-01-01" },
      });
      expectTypeOf(created.result).toEqualTypeOf<{ recordId: RecordId; version: Version }>();

      expectTypeOf(await table.read(created.result.recordId)).toEqualTypeOf<{
        id: RecordId;
        version: Version;
        created_at: Timestamp;
        updated_at: Timestamp;
        title: string | null;
        estimate: number | null;
        done: boolean | null;
        due: CalendarDate | null;
      }>();

      compileOnly(async () => {
        // @ts-expect-error a number Field does not take text
        await table.apply({ type: "createRecord", values: { estimate: "1" } });
        // @ts-expect-error an unknown Field Name does not compile
        await table.apply({ type: "createRecord", values: { titel: "a" } });
        const { version } = created.result;
        await table.apply(
          // @ts-expect-error updateRecord requires a RecordId, not a plain number
          { type: "updateRecord", recordId: 1, expectedVersion: version, values: {} },
        );
      });
    } finally {
      await doc.close();
    }
  });

  test("every call that touches a Document returns a Promise of the result it returned before", () => {
    type Fields = typeof tasksTable.fields;
    expectTypeOf(openDocument).returns.toEqualTypeOf<Promise<Document>>();

    compileOnly(async () => {
      const doc = await openDocument(":memory:");
      expectTypeOf(doc.apply(tasksTable)).toEqualTypeOf<
        Promise<Revised<CreateTableResult<Fields>>>
      >();
      const { result, seq } = await doc.apply(tasksTable);
      expectTypeOf(
        doc.apply({
          type: "addField",
          tableId: result.tableId,
          name: name.parse("x"),
          label: "X",
          fieldType: "text",
        }),
      ).toEqualTypeOf<Promise<Revised<AddFieldResult>>>();
      expectTypeOf(doc.apply({ type: "undo", seq })).toEqualTypeOf<Promise<Revised<UndoResult>>>();
      expectTypeOf(doc.table(result.tableId)).toEqualTypeOf<Promise<Table<Fields>>>();
      expectTypeOf(doc.schema()).toEqualTypeOf<Promise<DocumentSchema>>();
      expectTypeOf(doc.prune({ keepLast: 1 })).toEqualTypeOf<Promise<void>>();
      expectTypeOf(doc.checkInvariants()).toEqualTypeOf<Promise<Violation[]>>();
      expectTypeOf(doc.close()).toEqualTypeOf<Promise<void>>();

      const table = await doc.table(result.tableId);
      const created = table.apply({ type: "createRecord", values: { title: "a" } });
      expectTypeOf(created).toEqualTypeOf<Promise<Applied<CreateRecordResult>>>();
      const { recordId: id, version } = (await created).result;
      expectTypeOf(
        table.apply({ type: "updateRecord", recordId: id, expectedVersion: version, values: {} }),
      ).toEqualTypeOf<Promise<Applied<UpdateRecordResult>>>();
      expectTypeOf(
        table.apply({
          type: "batch",
          operations: [{ type: "createRecord", values: { done: true } }],
        }),
      ).toEqualTypeOf<
        Promise<Applied<RecordBatchResult<[{ type: "createRecord"; values: { done: true } }]>>>
      >();
      expectTypeOf(table.read(id))
        .resolves.toHaveProperty("estimate")
        .toEqualTypeOf<number | null>();
      expectTypeOf(table.recordSchema()).toEqualTypeOf<Promise<RecordSchema<Fields>>>();

      // @ts-expect-error a result is a Promise, not the result itself
      expectTypeOf(table.read(id)).toHaveProperty("estimate");
      // @ts-expect-error an unknown Field Name still does not compile
      await table.apply({ type: "createRecord", values: { titel: "a" } });
      // @ts-expect-error a number Field still does not take text
      await table.apply({ type: "createRecord", values: { estimate: "1" } });
    });
  });

  test("url, email and date Values are written as plain strings and read as Url, Email and CalendarDate", async () => {
    const doc = await openDocument(":memory:");
    try {
      const { result } = await doc.apply({
        type: "createTable",
        name: "contacts",
        label: "Contacts",
        fields: [
          { name: "site", label: "Site", fieldType: "url" },
          { name: "mail", label: "Mail", fieldType: "email" },
          { name: "born", label: "Born", fieldType: "date" },
        ],
      });
      const table = await doc.table(result.tableId);
      const site: string = "https://example.com";
      const mail: string = "someone@example.com";
      const born: string = "2000-01-01";

      const created = await table.apply({ type: "createRecord", values: { site, mail, born } });
      await table.apply({
        type: "updateRecord",
        recordId: created.result.recordId,
        expectedVersion: created.result.version,
        values: { site, mail, born },
      });
      const record = await table.read(created.result.recordId);
      expectTypeOf(record.site).toEqualTypeOf<Url | null>();
      expectTypeOf(record.mail).toEqualTypeOf<Email | null>();
      expectTypeOf(record.born).toEqualTypeOf<CalendarDate | null>();

      const values = (await table.recordSchema()).shape;
      expectTypeOf(values.site.parse(site)).toEqualTypeOf<Url | null>();
      expectTypeOf(values.mail.parse(mail)).toEqualTypeOf<Email | null>();
      expectTypeOf(values.born.parse(born)).toEqualTypeOf<CalendarDate | null>();
      expectTypeOf<Url>().toExtend<string>();
      expectTypeOf<Email>().not.toExtend<Url>();
      expectTypeOf<Url>().not.toExtend<CalendarDate>();

      const sendTo = (address: Email) => address;
      const visit = (link: Url) => link;
      compileOnly(async () => {
        // @ts-expect-error a plain string is not an Email
        sendTo(mail);
        // @ts-expect-error a plain string is not a Url
        visit(site);
        // @ts-expect-error an Email is not a Url
        if (record.mail !== null) visit(record.mail);
        // @ts-expect-error a url Field does not take a number
        await table.apply({ type: "createRecord", values: { site: 1 } });
      });
      if (record.mail !== null) sendTo(record.mail);
      if (record.site !== null) visit(record.site);
    } finally {
      await doc.close();
    }
  });

  test("a Link Value is a list of RecordIds on write and on read", async () => {
    await withNotes(async (notes, doc) => {
      const [described] = (await doc.schema()).tables;
      if (described === undefined) throw new Error("the notes Table is described");
      const note = (await notes.apply({ type: "createRecord", values: {} })).result.recordId;
      const { result } = await doc.apply({
        type: "createTable",
        name: "tasks",
        label: "Tasks",
        fields: [{ name: "notes", label: "Notes", fieldType: "link", targetTableId: described.id }],
      });
      const tasks = await doc.table(result.tableId);

      const created = await tasks.apply({ type: "createRecord", values: { notes: [note] } });
      await tasks.apply({ type: "createRecord", values: { notes: null } });
      expectTypeOf(await tasks.read(created.result.recordId)).toEqualTypeOf<{
        id: RecordId;
        version: Version;
        created_at: Timestamp;
        updated_at: Timestamp;
        notes: RecordId[];
      }>();
      expectTypeOf((await tasks.recordSchema()).shape.notes.parse(null)).toEqualTypeOf<
        RecordId[]
      >();
      expectTypeOf(
        (
          await doc.apply({
            type: "addField",
            tableId: result.tableId,
            name: "parent",
            label: "Parent",
            fieldType: "link",
            targetTableId: result.tableId,
          })
        ).result,
      ).toEqualTypeOf<{ fieldId: FieldId }>();

      compileOnly(async () => {
        // @ts-expect-error a plain number is not a RecordId
        await tasks.apply({ type: "createRecord", values: { notes: [1] } });
        // @ts-expect-error a Link Value is a list, not a single id
        await tasks.apply({ type: "createRecord", values: { notes: note } });
        const untargeted = { name: "notes", label: "Notes", fieldType: "link" } as const;
        await doc.apply(
          // @ts-expect-error a Link Field requires its targetTableId
          { type: "createTable", name: "other", label: "Other", fields: [untargeted] },
        );
        const link = { ...untargeted, type: "addField", tableId: described.id } as const;
        // @ts-expect-error a Link Field requires its targetTableId
        await doc.apply(link);
        // @ts-expect-error a plain number is not a TableId
        await doc.apply({ ...link, targetTableId: 1 });
        // @ts-expect-error only a Link Field has a targetTableId
        await doc.apply({ ...link, fieldType: "text", targetTableId: described.id });
      });
    });
  });

  test("ids and Names are branded; a plain value must be parsed first", async () => {
    await withNotes(async (table, doc) => {
      compileOnly(async () => {
        // @ts-expect-error a plain number is not a TableId
        await doc.table(1);
        // @ts-expect-error a plain number is not a RecordId
        await table.read(1);
      });

      expectTypeOf(tableId.parse(1)).toExtend<TableId>();
      expectTypeOf(recordId.parse(1)).toEqualTypeOf<RecordId>();
      expectTypeOf((await doc.schema()).tables[0]?.name).toEqualTypeOf<Name | undefined>();
      expectTypeOf<RecordId>().not.toExtend<TableId>();
    });
  });

  test("a Table opened by an id from schema() has its Fields typed by Name only", async () => {
    await withNotes(async (notes, doc) => {
      const { result } = await notes.apply({ type: "createRecord", values: { title: "a" } });
      const [described] = (await doc.schema()).tables;
      if (described === undefined) throw new Error("the notes Table is described");

      const record = await (await doc.table(described.id)).read(result.recordId);
      expectTypeOf(record.id).toEqualTypeOf<RecordId>();
      expectTypeOf(record["anything"]).toEqualTypeOf<
        string | number | boolean | RecordId[] | CalendarDate | Url | Email | null | undefined
      >();
    });
  });

  test("addField takes a branded TableId and returns the new FieldId", async () => {
    await withNotes(async (_, doc) => {
      const [described] = (await doc.schema()).tables;
      if (described === undefined) throw new Error("the notes Table is described");
      const op = {
        type: "addField",
        tableId: described.id,
        name: "due",
        label: "Due",
        fieldType: "date",
      } as const;

      expectTypeOf(await doc.apply(op)).toEqualTypeOf<{
        seq: Seq;
        revision: Revision;
        result: { fieldId: FieldId };
      }>();

      compileOnly(async () => {
        // @ts-expect-error a plain number is not a TableId
        await doc.apply({ ...op, tableId: 1 });
        // @ts-expect-error addField takes one Field, not a list
        await doc.apply({ ...op, fields: [] });
        // @ts-expect-error a Field type must be one the engine knows
        await doc.apply({ ...op, fieldType: "phone" });
        await doc.apply(
          // @ts-expect-error addField requires a Label
          { type: "addField", tableId: described.id, name: "due", fieldType: "date" },
        );
      });
    });
  });

  test("renameTable and renameField take branded ids and an optional Name and Label", async () => {
    await withNotes(async (_, doc) => {
      const [described] = (await doc.schema()).tables;
      const title = described?.fields[0];
      if (described === undefined || title === undefined) {
        throw new Error("the notes Table and its title Field are described");
      }

      expectTypeOf(
        await doc.apply({ type: "renameTable", tableId: described.id, label: "Memos" }),
      ).toEqualTypeOf<{ seq: Seq; revision: Revision; result: Record<string, never> }>();
      expectTypeOf(
        await doc.apply({ type: "renameField", fieldId: title.id, name: "headline" }),
      ).toEqualTypeOf<{ seq: Seq; revision: Revision; result: Record<string, never> }>();

      compileOnly(async () => {
        // @ts-expect-error a plain number is not a TableId
        await doc.apply({ type: "renameTable", tableId: 1, name: "memos" });
        // @ts-expect-error a plain number is not a FieldId
        await doc.apply({ type: "renameField", fieldId: 1, name: "headline" });
        // @ts-expect-error a FieldId is not a TableId
        await doc.apply({ type: "renameTable", tableId: title.id, name: "memos" });
        // @ts-expect-error renameField takes a fieldId, not a tableId
        await doc.apply({ type: "renameField", tableId: described.id, name: "headline" });
        // @ts-expect-error a rename does not change the Field type
        await doc.apply({ type: "renameField", fieldId: title.id, fieldType: "number" });
      });
    });
  });

  test("deleteTable and deleteField take branded ids and return an empty result", async () => {
    await withNotes(async (_, doc) => {
      const [described] = (await doc.schema()).tables;
      const [field] = described?.fields ?? [];
      if (described === undefined || field === undefined) throw new Error("notes is described");

      expectTypeOf(await doc.apply({ type: "deleteField", fieldId: field.id })).toEqualTypeOf<{
        seq: Seq;
        revision: Revision;
        result: Record<string, never>;
      }>();
      expectTypeOf(await doc.apply({ type: "deleteTable", tableId: described.id })).toEqualTypeOf<{
        seq: Seq;
        revision: Revision;
        result: Record<string, never>;
      }>();

      compileOnly(async () => {
        // @ts-expect-error a plain number is not a TableId
        await doc.apply({ type: "deleteTable", tableId: 1 });
        // @ts-expect-error a plain number is not a FieldId
        await doc.apply({ type: "deleteField", fieldId: 1 });
        // @ts-expect-error a FieldId is not a TableId
        await doc.apply({ type: "deleteTable", tableId: field.id });
        // @ts-expect-error a TableId is not a FieldId
        await doc.apply({ type: "deleteField", fieldId: described.id });
        // @ts-expect-error deleteTable takes nothing but the tableId
        await doc.apply({ type: "deleteTable", tableId: described.id, name: "notes" });
        // @ts-expect-error deleteField requires a fieldId
        await doc.apply({ type: "deleteField" });
      });
    });
  });

  test("a batch returns a tuple of its Operations' results", async () => {
    await withNotes(async (table, doc) => {
      const [described] = (await doc.schema()).tables;
      if (described === undefined) throw new Error("notes is described");

      const { result } = await doc.apply({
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
      expectTypeOf(await doc.table(result[0].tableId)).toEqualTypeOf<
        Table<typeof tasksTable.fields>
      >();

      const existing = (await table.apply({ type: "createRecord", values: {} })).result;
      const created = await table.apply({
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

      compileOnly(async () => {
        const nested = { type: "batch", operations: [] } as const;
        const createRecord = { type: "createRecord", values: {} } as const;
        const deleteNotes = { type: "deleteTable", tableId: described.id } as const;
        const numericTitle = { type: "createRecord", values: { title: 1 } } as const;
        // @ts-expect-error a batch holds at least one Operation
        await doc.apply({ type: "batch", operations: [] });
        // @ts-expect-error a batch holds no batch
        await doc.apply({ type: "batch", operations: [nested] });
        // @ts-expect-error a schema batch holds no Record Operation
        await doc.apply({ type: "batch", operations: [createRecord] });
        // @ts-expect-error a Record batch holds no schema Operation
        await table.apply({ type: "batch", operations: [deleteNotes] });
        // @ts-expect-error a Record batch checks Values against the Table's Fields
        await table.apply({ type: "batch", operations: [numericTitle] });
      });
    });
  });

  test("every apply returns a branded seq, and undo takes one back", async () => {
    await withNotes(async (table, doc) => {
      const created = await table.apply({ type: "createRecord", values: {} });
      expectTypeOf(created.seq).toEqualTypeOf<Seq>();
      expectTypeOf(
        (await table.apply({ type: "batch", operations: [{ type: "createRecord", values: {} }] }))
          .seq,
      ).toEqualTypeOf<Seq>();

      expectTypeOf(await doc.apply({ type: "undo", seq: created.seq })).toEqualTypeOf<{
        seq: Seq;
        revision: Revision;
        result: Record<string, never>;
      }>();
      expectTypeOf(await doc.prune({ keepLast: 0 })).toEqualTypeOf<void>();

      compileOnly(async () => {
        // @ts-expect-error a plain number is not a Seq
        await doc.apply({ type: "undo", seq: 1 });
        // @ts-expect-error a RecordId is not a Seq
        await doc.apply({ type: "undo", seq: created.result.recordId });
        // @ts-expect-error undo goes through the Document, not a Table
        await table.apply({ type: "undo", seq: created.seq });
        // @ts-expect-error undo takes nothing but the seq
        await doc.apply({ type: "undo", seq: created.seq, tableId: 1 });
        // @ts-expect-error an undo inside a batch is not allowed
        await doc.apply({ type: "batch", operations: [{ type: "undo", seq: created.seq }] });
        // @ts-expect-error prune takes how many entries to keep
        await doc.prune({ seq: created.seq });
      });
    });
  });

  test("updateRecord requires the Version it was based on, and returns the new one", async () => {
    await withNotes(async (table) => {
      const created = await table.apply({ type: "createRecord", values: {} });
      const { recordId, version } = created.result;

      expectTypeOf(
        await table.apply({ type: "updateRecord", recordId, expectedVersion: version, values: {} }),
      ).toEqualTypeOf<{ seq: Seq; result: { version: Version } }>();
      expectTypeOf((await table.read(recordId)).version).toEqualTypeOf<Version>();
      expectTypeOf((await table.recordSchema()).shape.version.parse(1)).toEqualTypeOf<Version>();

      compileOnly(async () => {
        // @ts-expect-error updateRecord requires an expectedVersion
        await table.apply({ type: "updateRecord", recordId, values: {} });
        // @ts-expect-error a plain number is not a Version
        await table.apply({ type: "updateRecord", recordId, expectedVersion: 1, values: {} });
        await table.apply(
          // @ts-expect-error a seq is not a Version
          { type: "updateRecord", recordId, expectedVersion: created.seq, values: {} },
        );
        await table.apply(
          // @ts-expect-error a RecordId is not a Version
          { type: "updateRecord", recordId, expectedVersion: recordId, values: {} },
        );
        // @ts-expect-error createRecord takes no expectedVersion
        await table.apply({ type: "createRecord", expectedVersion: version, values: {} });
        // @ts-expect-error a write never takes version in values
        await table.apply({ type: "createRecord", values: { version } });
      });
    });
  });

  test("deleteRecord takes a RecordId and the Version it was based on, and returns only its seq", async () => {
    await withNotes(async (table) => {
      const created = await table.apply({ type: "createRecord", values: {} });
      const { recordId: id, version } = created.result;
      const deleting = { type: "deleteRecord", recordId: id, expectedVersion: version } as const;

      expectTypeOf(await table.apply(deleting)).toEqualTypeOf<{
        seq: Seq;
        result: DeleteRecordResult;
      }>();
      expectTypeOf<DeleteRecordInput["recordId"]>().toEqualTypeOf<RecordId>();
      expectTypeOf<DeleteRecordInput["expectedVersion"]>().toEqualTypeOf<Version>();

      compileOnly(async () => {
        expectTypeOf(
          await table.apply({
            type: "batch",
            operations: [{ type: "createRecord", values: {} }, deleting],
          }),
        ).toEqualTypeOf<{ seq: Seq; result: [CreateRecordResult, DeleteRecordResult] }>();
        // @ts-expect-error deleteRecord requires a RecordId, not a plain number
        await table.apply({ type: "deleteRecord", recordId: 1, expectedVersion: version });
        // @ts-expect-error deleteRecord requires an expectedVersion
        await table.apply({ type: "deleteRecord", recordId: id });
        // @ts-expect-error a plain number is not a Version
        await table.apply({ type: "deleteRecord", recordId: id, expectedVersion: 1 });
        // @ts-expect-error deleteRecord takes no values
        await table.apply({ ...deleting, values: {} });
        // @ts-expect-error deleteRecord takes no other property
        await table.apply({ ...deleting, cascade: true });
        // @ts-expect-error deleteRecord is a Record Operation, not a schema Operation
        await (await openDocument(":memory:")).apply(deleting);
      });
    });
  });

  test("a Record reads created_at and updated_at as Timestamps, which no write takes", async () => {
    await withNotes(async (table) => {
      const created = await table.apply({ type: "createRecord", values: {} });
      const { recordId, version } = created.result;
      const { created_at, updated_at } = await table.read(recordId);
      const update = { type: "updateRecord", recordId, expectedVersion: version } as const;

      expectTypeOf(created_at).toEqualTypeOf<Timestamp>();
      expectTypeOf(updated_at).toEqualTypeOf<Timestamp>();
      expectTypeOf(
        (await table.recordSchema()).shape.created_at.parse(created_at),
      ).toEqualTypeOf<Timestamp>();
      expectTypeOf(
        (await table.recordSchema()).shape.updated_at.parse(updated_at),
      ).toEqualTypeOf<Timestamp>();
      expectTypeOf(timestamp.parse(created_at)).toEqualTypeOf<Timestamp>();

      compileOnly(async () => {
        // @ts-expect-error a plain string is not a Timestamp
        const plain: Timestamp = "2026-01-01T00:00:00.000Z";
        expectTypeOf(plain).toEqualTypeOf<Timestamp>();
        // @ts-expect-error a write never takes created_at in values
        await table.apply({ type: "createRecord", values: { created_at } });
        // @ts-expect-error a write never takes updated_at in values
        await table.apply({ ...update, values: { updated_at } });
        // @ts-expect-error createRecord takes no created_at next to its values
        await table.apply({ type: "createRecord", values: {}, created_at });
        // @ts-expect-error updateRecord takes no updated_at next to its values
        await table.apply({ ...update, values: {}, updated_at });
        // @ts-expect-error the clock reads milliseconds, not a Timestamp
        await openDocument(":memory:", { clock: () => created_at });
      });
    });
  });

  test("schema() and every doc.apply carry the Revision, which any apply can expect", async () => {
    await withNotes(async (table, doc) => {
      const { revision: current, tables } = await doc.schema();
      expectTypeOf(current).toEqualTypeOf<Revision>();
      const [described] = tables;
      if (described === undefined) throw new Error("notes is described");

      const renamed = await doc.apply(
        { type: "renameTable", tableId: described.id, label: "Memos" },
        { expectedRevision: current },
      );
      expectTypeOf(renamed.revision).toEqualTypeOf<Revision>();
      const created = await table.apply(
        { type: "createRecord", values: {} },
        { expectedRevision: renamed.revision },
      );
      expectTypeOf(created).toEqualTypeOf<{
        seq: Seq;
        result: { recordId: RecordId; version: Version };
      }>();
      await doc.apply({ type: "undo", seq: created.seq }, { expectedRevision: renamed.revision });
      await doc.apply(
        { type: "batch", operations: [{ type: "deleteTable", tableId: described.id }] },
        { expectedRevision: revision.parse(2) },
      );

      const remove = { type: "deleteTable", tableId: described.id } as const;
      compileOnly(async () => {
        // @ts-expect-error a plain number is not a Revision
        await doc.apply(remove, { expectedRevision: 2 });
        // @ts-expect-error a plain number is not a Revision
        await table.apply({ type: "createRecord", values: {} }, { expectedRevision: 2 });
        // @ts-expect-error a seq is not a Revision
        await doc.apply({ type: "undo", seq: created.seq }, { expectedRevision: created.seq });
        // @ts-expect-error apply options take nothing but expectedRevision
        await doc.apply(remove, { expectedRevision: current, force: true });
      });
    });
  });
});

describe("Query types", () => {
  test("a Query names the Table's Fields, takes the operators and Values of each Field type, and returns Records typed like read", async () => {
    await withNotes(async (notes, doc) => {
      const [described] = (await doc.schema()).tables;
      if (described === undefined) throw new Error("notes is described");
      const note = (await notes.apply({ type: "createRecord", values: {} })).result.recordId;
      const { result } = await doc.apply({
        ...tasksTable,
        fields: [
          ...tasksTable.fields,
          { name: "notes", label: "Notes", fieldType: "link", targetTableId: described.id },
        ],
      });
      const tasks = await doc.table(result.tableId);
      type Fields = [
        ...typeof tasksTable.fields,
        { name: "notes"; label: "Notes"; fieldType: "link"; targetTableId: typeof described.id },
      ];

      const queried = await tasks.query({
        filter: [
          { field: "title", op: "contains", value: "a" },
          { field: "title", op: "isEmpty" },
          { field: "estimate", op: "gte", value: 1 },
          { field: "estimate", op: "lt", value: 10 },
          { field: "done", op: "eq", value: false },
          { field: "due", op: "before", value: "2026-01-01" },
          { field: "notes", op: "includes", value: note },
          { field: "notes", op: "isEmpty" },
          { field: "id", op: "in", value: [note] },
          { field: "created_at", op: "after", value: "2026-01-01T00:00:00.000Z" },
          { field: "updated_at", op: "eq", value: "2026-01-01T00:00:00.000Z" },
        ],
        sort: [{ field: "due", desc: true }, { field: "updated_at" }, { field: "id" }],
        page: { index: 0, size: 500 },
      });
      expectTypeOf(queried).toEqualTypeOf<QueryResult<Fields>>();
      expectTypeOf(queried.records).toEqualTypeOf<Awaited<ReturnType<typeof tasks.read>>[]>();
      expectTypeOf(queried.records).toEqualTypeOf<RecordOf<Fields>[]>();
      expectTypeOf(queried.rowCount).toEqualTypeOf<number>();
      expectTypeOf(queried.revision).toEqualTypeOf<Revision>();
      expectTypeOf<Parameters<typeof tasks.query>[0]>().toEqualTypeOf<QueryInput<Fields>>();
      expectTypeOf<z.input<ReturnType<typeof querySchemaOf<Fields>>>>().toEqualTypeOf<
        QueryInput<Fields>
      >();

      const page = { index: 0, size: 10 };
      compileOnly(async () => {
        // @ts-expect-error a Query names only the Table's Fields
        await tasks.query({ filter: [{ field: "titel", op: "isEmpty" }], page });
        // @ts-expect-error version is not a Query Column
        await tasks.query({ filter: [{ field: "version", op: "eq", value: 1 }], page });
        // @ts-expect-error a number has no contains
        await tasks.query({ filter: [{ field: "estimate", op: "contains", value: "1" }], page });
        // @ts-expect-error a date compares by before and after, not lt
        await tasks.query({ filter: [{ field: "due", op: "lt", value: "2026-01-01" }], page });
        // @ts-expect-error text has no includes
        await tasks.query({ filter: [{ field: "title", op: "includes", value: note }], page });
        // @ts-expect-error a Link has no eq
        await tasks.query({ filter: [{ field: "notes", op: "eq", value: [note] }], page });
        // @ts-expect-error a number compares with a number
        await tasks.query({ filter: [{ field: "estimate", op: "eq", value: "1" }], page });
        // @ts-expect-error a checkbox compares with a boolean
        await tasks.query({ filter: [{ field: "done", op: "eq", value: 1 }], page });
        // @ts-expect-error a plain number is not a RecordId
        await tasks.query({ filter: [{ field: "notes", op: "includes", value: 1 }], page });
        // @ts-expect-error id in takes RecordIds
        await tasks.query({ filter: [{ field: "id", op: "in", value: [1] }], page });
        // @ts-expect-error isEmpty takes no Value
        await tasks.query({ filter: [{ field: "title", op: "isEmpty", value: "" }], page });
        // @ts-expect-error a condition holds nothing but field, op and value
        await tasks.query({ filter: [{ field: "title", op: "isEmpty", not: true }], page });
        // @ts-expect-error a Link is not a sort key
        await tasks.query({ sort: [{ field: "notes" }], page });
        // @ts-expect-error a sort key is a Field of the Table
        await tasks.query({ sort: [{ field: "titel" }], page });
        // @ts-expect-error a Query needs a page
        await tasks.query({ filter: [] });
        // @ts-expect-error a plain number is not a Revision
        await tasks.query({ page, expectedRevision: 1 });
        // @ts-expect-error a result is a Promise
        expectTypeOf(tasks.query({ page })).toHaveProperty("records");
      });
    });
  });

  test("a Table opened by an id from schema() takes any Field Name in a Query", async () => {
    await withNotes(async (_, doc) => {
      const [described] = (await doc.schema()).tables;
      if (described === undefined) throw new Error("notes is described");
      const table = await doc.table(described.id);
      const { records } = await table.query({
        filter: [{ field: "title", op: "eq", value: "a" }],
        sort: [{ field: "body" }],
        page: { index: 0, size: 1 },
      });
      expectTypeOf(records).toEqualTypeOf<RecordOf[]>();
      compileOnly(async () => {
        await table.query({
          // @ts-expect-error the operator still decides the Value type
          filter: [{ field: "x", op: "lt", value: "a" }],
          page: { index: 0, size: 1 },
        });
      });
    });
  });
});

describe("SQL statements", () => {
  test("are built only by the sql tag from constant text, quoted identifiers and placeholders", async () => {
    const db = await openSqlite(":memory:");
    try {
      const notes = name.parse("notes");
      const title = name.parse("title");
      await db.run(
        sql`CREATE TABLE ${quote(notes)} (${quote("id")} INTEGER PRIMARY KEY, ${quote(title)})`,
      );
      await db.run(sql`INSERT INTO ${quote(notes)} (${quote(title)}) VALUES (?)`, [
        "x'); DROP TABLE notes; --",
      ]);
      expectTypeOf(await db.all(sql`SELECT ${quote("_tables")} FROM ${quote(notes)}`)).toBeArray();

      const label = "x'); DROP TABLE notes; --";
      compileOnly(async () => {
        // @ts-expect-error the adapter takes no plain string
        await db.run(`DELETE FROM ${notes}`);
        // @ts-expect-error the adapter takes no plain string
        await db.all("SELECT 1");
        // @ts-expect-error a look-alike object is not a statement
        await db.run({ text: "DELETE FROM notes" });
        // @ts-expect-error a look-alike object is not a fragment
        await db.run(sql`DELETE FROM ${{ text: "notes" }}`);
        // @ts-expect-error a plain string is not an identifier or a fragment
        await db.run(sql`UPDATE ${quote(notes)} SET ${quote(title)} = '${label}'`);
        // @ts-expect-error a Value is never interpolated
        await db.run(sql`DELETE FROM ${quote(notes)} WHERE ${quote("id")} = ${1}`);
        // @ts-expect-error only a Name or an Engine name is quoted
        quote("Not a Name");
        // @ts-expect-error a quoted identifier is not a Name
        quote(quote(notes));
      });
    } finally {
      await db.close();
    }
  });
});

describe("NameTakenError", () => {
  test("carries a TakenName: a Table's Name, or a Field's Name with its TableId", () => {
    const due = name.parse("due");
    const notes = tableId.parse(1);
    const refused = new NameTakenError({ kind: "field", name: due, tableId: notes }, ["name"]);

    expectTypeOf(refused.taken).toEqualTypeOf<TakenName>();
    expectTypeOf(refused.path).toEqualTypeOf<readonly PropertyKey[]>();
    expectTypeOf(refused.taken.kind).toEqualTypeOf<"table" | "field">();
    expectTypeOf(refused.taken.name).toEqualTypeOf<Name>();
    if (refused.taken.kind === "field") {
      expectTypeOf(refused.taken.tableId).toEqualTypeOf<z.output<typeof tableId>>();
    } else {
      expectTypeOf(refused.taken).not.toHaveProperty("tableId");
    }
    expectTypeOf(new NameTakenError({ kind: "table", name: due })).toEqualTypeOf<NameTakenError>();
    compileOnly(() => {
      // @ts-expect-error a Field's taken Name needs its TableId
      new NameTakenError({ kind: "field", name: due });
      // @ts-expect-error a Table's taken Name has no TableId
      new NameTakenError({ kind: "table", name: due, tableId: notes });
      // @ts-expect-error a plain string is not a Name
      new NameTakenError({ kind: "table", name: "due" });
      // @ts-expect-error a plain number is not a TableId
      new NameTakenError({ kind: "field", name: due, tableId: 1 });
    });
  });
});
