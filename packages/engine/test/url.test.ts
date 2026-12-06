import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";

import { openDocument } from "@tablecore/engine";
import { type CreateTableInput, fieldValue } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import {
  acceptedUrl,
  notAUrl,
  pinnedUrls,
  rejectionOf,
  stamped,
  testClock,
  untyped,
  withTable,
  withTempFile,
} from "./support.ts";

const sitesTable = {
  type: "createTable",
  name: "sites",
  label: "Sites",
  fields: [
    { name: "home", label: "Home", fieldType: "url" },
    { name: "docs", label: "Docs", fieldType: "url" },
  ],
} as const satisfies CreateTableInput;

const issuePaths = (error: unknown) =>
  error instanceof ZodError ? error.issues.map((issue) => issue.path) : error;

describe("url", () => {
  test("a url Value written with createRecord reads back", () => {
    withTable(sitesTable, (table, doc) => {
      const { result } = table.apply({
        type: "createRecord",
        values: { home: "https://example.com/a?b=1" },
      });

      expect(table.read(result.recordId)).toEqual<unknown>({
        id: result.recordId,
        version: result.version,
        ...stamped,
        home: "https://example.com/a?b=1",
        docs: null,
      });
      expect(doc.schema().tables[0]?.fields.map((field) => field.fieldType)).toEqual([
        "url",
        "url",
      ]);
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("addField adds a url Field that schema() lists and recordSchema() validates", () => {
    withTable(sitesTable, (_, doc) => {
      const [described] = doc.schema().tables;
      if (described === undefined) throw new Error("the Table is described");

      const { result } = doc.apply({
        type: "addField",
        tableId: described.id,
        name: "site",
        label: "Site",
        fieldType: "url",
      });

      expect(doc.schema().tables[0]?.fields.at(-1)).toEqual<unknown>({
        id: result.fieldId,
        name: "site",
        label: "Site",
        fieldType: "url",
      });
      const table = doc.table(described.id);
      const values = table.recordSchema().shape;
      expect(values["site"]?.safeParse("https://example.com").success).toBe(true);
      expect(values["site"]?.safeParse("").success).toBe(false);
      const { result: created } = table.apply({
        type: "createRecord",
        values: { site: "https://example.com" },
      });
      expect<unknown>(table.read(created.recordId)["site"]).toBe("https://example.com");
      expect(doc.checkInvariants()).toEqual([]);
    });
  });

  test("reads do not check the rules again: a url or email Value stored under another rule reads back", () => {
    withTempFile((path) => {
      const written = openDocument(path, { clock: testClock });
      const { result } = written.apply({
        type: "createTable",
        name: "contacts",
        label: "Contacts",
        fields: [
          { name: "site", label: "Site", fieldType: "url" },
          { name: "mail", label: "Mail", fieldType: "email" },
        ],
      });
      const created = written.table(result.tableId).apply({ type: "createRecord", values: {} });
      written.close();

      const raw = new Database(path);
      raw.run("UPDATE contacts SET site = 'ftp://example.com', mail = 'someone@localhost'");
      raw.close();

      const reopened = openDocument(path, { clock: testClock });
      try {
        const record = reopened.table(result.tableId).read(created.result.recordId);
        expect<unknown>(record.site).toBe("ftp://example.com");
        expect<unknown>(record.mail).toBe("someone@localhost");
      } finally {
        reopened.close();
      }
    });
  });

  test.each(pinnedUrls.accepted.map((url) => [url.slice(0, 60), url]))(
    "accepts and reads back exactly %p",
    (_, url) => {
      withTable(sitesTable, (table) => {
        const { result } = table.apply({ type: "createRecord", values: { home: url } });

        expect<unknown>(table.read(result.recordId)["home"]).toBe(url);
      });
    },
  );

  test.each(pinnedUrls.rejected.map((bad) => [JSON.stringify(bad).slice(0, 60), bad]))(
    "rejects %s, naming the Field",
    (_, bad) => {
      withTable(sitesTable, (table, doc) => {
        const error = rejectionOf(() =>
          untyped(table).apply({ type: "createRecord", values: { home: bad } }),
        );

        expect(error).toBeInstanceOf(ZodError);
        expect(issuePaths(error)).toEqual([["values", "home"]]);
        expect(doc.checkInvariants()).toEqual([]);
      });
    },
  );

  test("any http or https link with a host, port, path, query or fragment reads back exactly", () => {
    fc.assert(
      fc.property(acceptedUrl, (url) => {
        withTable(sitesTable, (table) => {
          const { result } = table.apply({ type: "createRecord", values: {} });
          table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { home: url },
          });

          expect<unknown>(table.read(result.recordId)["home"]).toBe(url);
        });
      }),
    );
  });

  test("another protocol, a missing scheme, credentials, surrounding space, an over-long link or a non-string is rejected, naming the Field", () => {
    fc.assert(
      fc.property(fc.option(acceptedUrl), notAUrl, (before, bad) => {
        withTable(sitesTable, (table) => {
          const { result } = table.apply({ type: "createRecord", values: { home: before } });
          const read = table.read(result.recordId);

          const error = rejectionOf(() =>
            untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { home: bad },
            }),
          );

          expect(error).toBeInstanceOf(ZodError);
          expect(issuePaths(error)).toEqual([["values", "home"]]);
          expect(table.read(result.recordId)).toEqual(read);
        });
      }),
    );
  });

  test("null clears a Value", () => {
    fc.assert(
      fc.property(acceptedUrl, (url) => {
        withTable(sitesTable, (table) => {
          const { result } = table.apply({ type: "createRecord", values: { home: url } });
          table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { home: null },
          });

          expect(table.read(result.recordId)["home"]).toBeNull();
        });
      }),
    );
  });

  test("round-trip fidelity: a write is rejected and changes nothing, or reads back exactly as written", () => {
    const normalize = fieldValue.url.nullable();
    const anyInput = fc.oneof(acceptedUrl, notAUrl, fc.constant(null));

    fc.assert(
      fc.property(fc.option(acceptedUrl), anyInput, (before, input) => {
        withTable(sitesTable, (table, doc) => {
          const { result } = table.apply({ type: "createRecord", values: { home: before } });
          expect(doc.checkInvariants()).toEqual([]);
          const previous = table.read(result.recordId);

          let rejected = false;
          try {
            untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { home: input },
            });
          } catch (error) {
            expect(issuePaths(error)).toEqual([["values", "home"]]);
            rejected = true;
          }

          const read = table.read(result.recordId);
          if (rejected) {
            expect(read).toEqual(previous);
          } else {
            expect<unknown>(read["home"]).toBe(input);
            expect<unknown>(read["home"]).toBe(normalize.parse(read["home"]));
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
