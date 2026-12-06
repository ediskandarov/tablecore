import { Database } from "bun:sqlite";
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
  test("an email Value written with createRecord reads back", () => {
    withTable(contactsTable, (table, doc) => {
      const { result } = table.apply({
        type: "createRecord",
        values: { work: "someone@example.com" },
      });

      expect(table.read(result.recordId)).toEqual<unknown>({
        id: result.recordId,
        version: result.version,
        ...stamped,
        work: "someone@example.com",
        private: null,
      });
      expect(doc.schema().tables[0]?.fields.map((field) => field.fieldType)).toEqual([
        "email",
        "email",
      ]);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("addField adds an email Field that schema() lists and recordSchema() validates", () => {
    withTable(contactsTable, (_, doc) => {
      const [described] = doc.schema().tables;
      if (described === undefined) throw new Error("the Table is described");

      const { result } = doc.apply({
        type: "addField",
        tableId: described.id,
        name: "mail",
        label: "Mail",
        fieldType: "email",
      });

      expect(doc.schema().tables[0]?.fields.at(-1)).toEqual<unknown>({
        id: result.fieldId,
        name: "mail",
        label: "Mail",
        fieldType: "email",
      });
      const table = doc.table(described.id);
      const values = table.recordSchema().shape;
      expect(values["mail"]?.safeParse("someone@example.com").success).toBe(true);
      expect(values["mail"]?.safeParse("").success).toBe(false);
      const { result: created } = table.apply({
        type: "createRecord",
        values: { mail: "someone@example.com" },
      });
      expect<unknown>(table.read(created.recordId)["mail"]).toBe("someone@example.com");
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("reads do not check the rules again: an email Value stored under another rule reads back", () => {
    withTempFile((path) => {
      const written = openDocument(path, { clock: testClock });
      const { result } = written.apply(contactsTable);
      const created = written.table(result.tableId).apply({ type: "createRecord", values: {} });
      written.close();

      const raw = new Database(path);
      raw.run("UPDATE contacts SET work = 'someone@localhost'");
      raw.close();

      const reopened = openDocument(path, { clock: testClock });
      try {
        const record = reopened.table(result.tableId).read(created.result.recordId);
        expect<unknown>(record.work).toBe("someone@localhost");
      } finally {
        reopened.close();
      }
    });
  });

  test("checkInvariants() checks the rules again: a stored email Value that breaks them is a recordConformance violation", () => {
    const { result, violations } = corruptDocument(
      contactsTable,
      ["UPDATE contacts SET work = 'someone@localhost'"],
      (doc, created) => {
        doc.table(created.tableId).apply({ type: "createRecord", values: {} });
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
    (_, email) => {
      withTable(contactsTable, (table) => {
        const { result } = table.apply({ type: "createRecord", values: { work: email } });

        expect<unknown>(table.read(result.recordId)["work"]).toBe(email);
      });
    },
  );

  test.each(pinnedEmails.rejected.map((bad) => [JSON.stringify(bad).slice(0, 60), bad]))(
    "rejects %s, naming the Field",
    (_, bad) => {
      withTable(contactsTable, (table, doc) => {
        const error = rejectionOf(() =>
          untyped(table).apply({ type: "createRecord", values: { work: bad } }),
        );

        expect(error).toBeInstanceOf(ZodError);
        expect(issuePaths(error)).toEqual([["values", "work"]]);
        expect(doc.checkInvariants()).toEqual([]);
      });
    },
  );

  test("any address of the documented form reads back exactly", () => {
    fc.assert(
      fc.property(acceptedEmail, (email) => {
        withTable(contactsTable, (table) => {
          const { result } = table.apply({ type: "createRecord", values: {} });
          table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { work: email },
          });

          expect<unknown>(table.read(result.recordId)["work"]).toBe(email);
        });
      }),
    );
  });

  test("an address without a domain, with surrounding space, quotes, an IP literal, non-ASCII letters, or a non-string is rejected, naming the Field", () => {
    fc.assert(
      fc.property(fc.option(acceptedEmail), notAnEmail, (before, bad) => {
        withTable(contactsTable, (table) => {
          const { result } = table.apply({ type: "createRecord", values: { work: before } });
          const read = table.read(result.recordId);

          const error = rejectionOf(() =>
            untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { work: bad },
            }),
          );

          expect(error).toBeInstanceOf(ZodError);
          expect(issuePaths(error)).toEqual([["values", "work"]]);
          expect(table.read(result.recordId)).toEqual(read);
        });
      }),
    );
  });

  test("null clears a Value", () => {
    fc.assert(
      fc.property(acceptedEmail, (email) => {
        withTable(contactsTable, (table) => {
          const { result } = table.apply({ type: "createRecord", values: { work: email } });
          table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { work: null },
          });

          expect(table.read(result.recordId)["work"]).toBeNull();
        });
      }),
    );
  });

  test("round-trip fidelity: a write is rejected and changes nothing, or reads back exactly as written", () => {
    const normalize = fieldValue.email.nullable();
    const anyInput = fc.oneof(acceptedEmail, notAnEmail, fc.constant(null));

    fc.assert(
      fc.property(fc.option(acceptedEmail), anyInput, (before, input) => {
        withTable(contactsTable, (table, doc) => {
          const { result } = table.apply({ type: "createRecord", values: { work: before } });
          expect(doc.checkInvariants()).toEqual([]);
          const previous = table.read(result.recordId);

          let rejected = false;
          try {
            untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { work: input },
            });
          } catch (error) {
            expect(issuePaths(error)).toEqual([["values", "work"]]);
            rejected = true;
          }

          const read = table.read(result.recordId);
          if (rejected) {
            expect(read).toEqual(previous);
          } else {
            expect<unknown>(read["work"]).toBe(input);
            expect<unknown>(read["work"]).toBe(normalize.parse(read["work"]));
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
