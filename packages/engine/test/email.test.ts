import { describe, expect, test } from "bun:test";

import { openDocument } from "@tablecore/engine";
import { type CreateTableInput, fieldValue } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import {
  acceptedEmail,
  corruptDocument,
  issuePaths,
  notAnEmail,
  pinnedEmails,
  rejectionOf,
  stamped,
  testClock,
  untyped,
  withTable,
  withTempFile,
  writeRaw,
} from "./support.ts";

const contactsTable = {
  type: "createTable",
  name: "contacts",
  label: "Contacts",
  fields: [
    { name: "work", label: "Work", fieldType: "email" },
    { name: "private", label: "Private", fieldType: "email" },
  ],
} as const satisfies CreateTableInput;

describe("email", () => {
  test("an email Value written with createRecord reads back", async () => {
    await withTable(contactsTable, async (table, doc) => {
      const { result } = await table.apply({
        type: "createRecord",
        values: { work: "someone@example.com" },
      });

      expect(await table.read(result.recordId)).toEqual<unknown>({
        id: result.recordId,
        version: result.version,
        ...stamped,
        work: "someone@example.com",
        private: null,
      });
      expect((await doc.schema()).tables[0]?.fields.map((field) => field.fieldType)).toEqual([
        "email",
        "email",
      ]);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("addField adds an email Field that schema() lists and recordSchema() validates", async () => {
    await withTable(contactsTable, async (_, doc) => {
      const [described] = (await doc.schema()).tables;
      if (described === undefined) throw new Error("the Table is described");

      const { result } = await doc.apply({
        type: "addField",
        tableId: described.id,
        name: "mail",
        label: "Mail",
        fieldType: "email",
      });

      expect((await doc.schema()).tables[0]?.fields.at(-1)).toEqual<unknown>({
        id: result.fieldId,
        name: "mail",
        label: "Mail",
        fieldType: "email",
      });
      const table = await doc.table(described.id);
      const values = (await table.recordSchema()).shape;
      expect(values["mail"]?.safeParse("someone@example.com").success).toBe(true);
      expect(values["mail"]?.safeParse("").success).toBe(false);
      const { result: created } = await table.apply({
        type: "createRecord",
        values: { mail: "someone@example.com" },
      });
      expect<unknown>((await table.read(created.recordId))["mail"]).toBe("someone@example.com");
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("reads do not check the rules again: an email Value stored under another rule reads back", async () => {
    await withTempFile(async (path) => {
      const written = await openDocument(path, { clock: testClock });
      const { result } = await written.apply(contactsTable);
      const created = await (
        await written.table(result.tableId)
      ).apply({ type: "createRecord", values: {} });
      await written.close();

      await writeRaw(path, ["UPDATE contacts SET work = 'someone@localhost'"]);

      const reopened = await openDocument(path, { clock: testClock });
      try {
        const record = await (await reopened.table(result.tableId)).read(created.result.recordId);
        expect<unknown>(record.work).toBe("someone@localhost");
      } finally {
        await reopened.close();
      }
    });
  });

  test("checkInvariants() checks the rules again: a stored email Value that breaks them is a recordConformance violation", async () => {
    const { result, violations } = await corruptDocument(
      contactsTable,
      ["UPDATE contacts SET work = 'someone@localhost'"],
      async (doc, created) => {
        await (await doc.table(created.tableId)).apply({ type: "createRecord", values: {} });
      },
    );

    expect(violations).toEqual<unknown>([
      {
        invariant: "recordConformance",
        tableId: result.tableId,
        recordId: 1,
        issues: [expect.objectContaining({ code: "invalid_format", path: ["work"] })],
      },
    ]);
  });

  test.each(pinnedEmails.accepted.map((email) => [email.slice(0, 60), email]))(
    "accepts and reads back exactly %p",
    async (_, email) => {
      await withTable(contactsTable, async (table) => {
        const { result } = await table.apply({ type: "createRecord", values: { work: email } });

        expect<unknown>((await table.read(result.recordId))["work"]).toBe(email);
      });
    },
  );

  test.each(pinnedEmails.rejected.map((bad) => [JSON.stringify(bad).slice(0, 60), bad]))(
    "rejects %s, naming the Field",
    async (_, bad) => {
      await withTable(contactsTable, async (table, doc) => {
        const error = await rejectionOf(() =>
          untyped(table).apply({ type: "createRecord", values: { work: bad } }),
        );

        expect(error).toBeInstanceOf(ZodError);
        expect(issuePaths(error)).toEqual([["values", "work"]]);
        expect(await doc.checkInvariants()).toEqual([]);
      });
    },
  );

  test("any address of the documented form reads back exactly", async () => {
    await fc.assert(
      fc.asyncProperty(acceptedEmail, async (email) => {
        await withTable(contactsTable, async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: {} });
          await table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { work: email },
          });

          expect<unknown>((await table.read(result.recordId))["work"]).toBe(email);
        });
      }),
    );
  });

  test("an address without a domain, with surrounding space, quotes, an IP literal, non-ASCII letters, or a non-string is rejected, naming the Field", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(acceptedEmail), notAnEmail, async (before, bad) => {
        await withTable(contactsTable, async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: { work: before } });
          const read = await table.read(result.recordId);

          const error = await rejectionOf(() =>
            untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { work: bad },
            }),
          );

          expect(error).toBeInstanceOf(ZodError);
          expect(issuePaths(error)).toEqual([["values", "work"]]);
          expect(await table.read(result.recordId)).toEqual(read);
        });
      }),
    );
  });

  test("null clears a Value", async () => {
    await fc.assert(
      fc.asyncProperty(acceptedEmail, async (email) => {
        await withTable(contactsTable, async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: { work: email } });
          await table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { work: null },
          });

          expect((await table.read(result.recordId))["work"]).toBeNull();
        });
      }),
    );
  });

  test("round-trip fidelity: a write is rejected and changes nothing, or reads back exactly as written", async () => {
    const normalize = fieldValue.email.nullable();
    const anyInput = fc.oneof(acceptedEmail, notAnEmail, fc.constant(null));

    await fc.assert(
      fc.asyncProperty(fc.option(acceptedEmail), anyInput, async (before, input) => {
        await withTable(contactsTable, async (table, doc) => {
          const { result } = await table.apply({ type: "createRecord", values: { work: before } });
          expect(await doc.checkInvariants()).toEqual([]);
          const previous = await table.read(result.recordId);

          let rejected = false;
          try {
            await untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { work: input },
            });
          } catch (error) {
            expect(issuePaths(error)).toEqual([["values", "work"]]);
            rejected = true;
          }

          const read = await table.read(result.recordId);
          if (rejected) {
            expect(read).toEqual(previous);
          } else {
            expect<unknown>(read["work"]).toBe(input);
            expect<unknown>(read["work"]).toBe(normalize.parse(read["work"]));
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
