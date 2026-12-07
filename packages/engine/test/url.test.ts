import { describe, expect, test } from "bun:test";

import { openDocument } from "@tablecore/engine";
import { type CreateTableInput, fieldValue } from "@tablecore/schema";
import fc from "fast-check";
import { ZodError } from "zod";

import {
  acceptedUrl,
  corruptDocument,
  issuePaths,
  notAUrl,
  pinnedUrls,
  rejectionOf,
  stamped,
  testClock,
  untyped,
  urlLike,
  withTable,
  withTempFile,
  writeRaw,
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

describe("url", () => {
  test("a url Value written with createRecord reads back", async () => {
    await withTable(sitesTable, async (table, doc) => {
      const { result } = await table.apply({
        type: "createRecord",
        values: { home: "https://example.com/a?b=1" },
      });

      expect(await table.read(result.recordId)).toEqual<unknown>({
        id: result.recordId,
        version: result.version,
        ...stamped,
        home: "https://example.com/a?b=1",
        docs: null,
      });
      expect((await doc.schema()).tables[0]?.fields.map((field) => field.fieldType)).toEqual([
        "url",
        "url",
      ]);
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("addField adds a url Field that schema() lists and recordSchema() validates", async () => {
    await withTable(sitesTable, async (_, doc) => {
      const [described] = (await doc.schema()).tables;
      if (described === undefined) throw new Error("the Table is described");

      const { result } = await doc.apply({
        type: "addField",
        tableId: described.id,
        name: "site",
        label: "Site",
        fieldType: "url",
      });

      expect((await doc.schema()).tables[0]?.fields.at(-1)).toEqual<unknown>({
        id: result.fieldId,
        name: "site",
        label: "Site",
        fieldType: "url",
      });
      const table = await doc.table(described.id);
      const values = (await table.recordSchema()).shape;
      expect(values["site"]?.safeParse("https://example.com").success).toBe(true);
      expect(values["site"]?.safeParse("").success).toBe(false);
      const { result: created } = await table.apply({
        type: "createRecord",
        values: { site: "https://example.com" },
      });
      expect<unknown>((await table.read(created.recordId))["site"]).toBe("https://example.com");
      expect(await doc.checkInvariants()).toEqual([]);
    });
  });

  test("reads do not check the rules again: a url Value stored under another rule reads back", async () => {
    await withTempFile(async (path) => {
      const written = await openDocument(path, { clock: testClock });
      const { result } = await written.apply(sitesTable);
      const created = await (
        await written.table(result.tableId)
      ).apply({ type: "createRecord", values: {} });
      await written.close();

      await writeRaw(path, [
        "UPDATE sites SET home = 'ftp://example.com', docs = 'https://@a.io/ x'",
      ]);

      const reopened = await openDocument(path, { clock: testClock });
      try {
        const record = await (await reopened.table(result.tableId)).read(created.result.recordId);
        expect<unknown>(record.home).toBe("ftp://example.com");
        expect<unknown>(record.docs).toBe("https://@a.io/ x");
      } finally {
        await reopened.close();
      }
    });
  });

  test("checkInvariants() checks the rules again: a stored url Value that breaks them is a recordConformance violation", async () => {
    const { result, violations } = await corruptDocument(
      sitesTable,
      ["UPDATE sites SET docs = 'https://@a.io/ x' WHERE id = 2"],
      async (doc, created) => {
        const table = await doc.table(created.tableId);
        await table.apply({ type: "createRecord", values: { docs: "https://a.io" } });
        await table.apply({ type: "createRecord", values: { docs: "https://a.io" } });
      },
    );

    expect(violations).toEqual<unknown>([
      {
        invariant: "recordConformance",
        tableId: result.tableId,
        recordId: 2,
        issues: [
          expect.objectContaining({
            path: ["docs"],
            message: "Url must not contain whitespace or a control character",
          }),
        ],
      },
    ]);
  });

  test.each(pinnedUrls.accepted.map((url) => [url.slice(0, 60), url]))(
    "accepts and reads back exactly %p",
    async (_, url) => {
      await withTable(sitesTable, async (table) => {
        const { result } = await table.apply({ type: "createRecord", values: { home: url } });

        expect<unknown>((await table.read(result.recordId))["home"]).toBe(url);
      });
    },
  );

  test.each(pinnedUrls.rejected.map((bad) => [JSON.stringify(bad).slice(0, 60), bad]))(
    "rejects %s, naming the Field",
    async (_, bad) => {
      await withTable(sitesTable, async (table, doc) => {
        const error = await rejectionOf(() =>
          untyped(table).apply({ type: "createRecord", values: { home: bad } }),
        );

        expect(error).toBeInstanceOf(ZodError);
        expect(issuePaths(error)).toEqual([["values", "home"]]);
        expect(await doc.checkInvariants()).toEqual([]);
      });
    },
  );

  test.each([
    ["https://a.io/ x", "Url must not contain whitespace or a control character"],
    ["https://a.io/\u0000", "Url must not contain whitespace or a control character"],
    [" https://a.io", "Url must not contain whitespace or a control character"],
    ["https://a.io:99999", "Url must be an http or https link"],
    ["ftp://a.io", "Url must be an http or https link"],
    ["a.io", "Url must be an http or https link"],
    ["https:///a.io", "Url must have a host"],
    ["https://@host", "Url must not hold a username or password before the host"],
    ["https://user:pw@a.io", "Url must not hold a username or password before the host"],
    ["https://a.io/\ud800", "Url must not contain lone surrogates"],
    [
      `https://a.io/${"a".repeat(2049 - "https://a.io/".length)}`,
      "Url must be at most 2048 characters",
    ],
  ])("rejects %p with one issue that names its rule", async (bad, message) => {
    await withTable(sitesTable, async (table) => {
      const error = await rejectionOf(() =>
        table.apply({ type: "createRecord", values: { home: bad } }),
      );

      expect(error).toBeInstanceOf(ZodError);
      expect(error instanceof ZodError && error.issues.map((issue) => issue.message)).toEqual([
        message,
      ]);
    });
  });

  test("any http or https link with a host, port, path, query or fragment reads back exactly", async () => {
    await fc.assert(
      fc.asyncProperty(acceptedUrl, async (url) => {
        await withTable(sitesTable, async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: {} });
          await table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { home: url },
          });

          expect<unknown>((await table.read(result.recordId))["home"]).toBe(url);
        });
      }),
    );
  });

  test("another protocol, a missing scheme, an @ before the host, whitespace or a control character, an over-long link or a non-string is rejected, naming the Field", async () => {
    await fc.assert(
      fc.asyncProperty(fc.option(acceptedUrl), notAUrl, async (before, bad) => {
        await withTable(sitesTable, async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: { home: before } });
          const read = await table.read(result.recordId);

          const error = await rejectionOf(() =>
            untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { home: bad },
            }),
          );

          expect(error).toBeInstanceOf(ZodError);
          expect(issuePaths(error)).toEqual([["values", "home"]]);
          expect(await table.read(result.recordId)).toEqual(read);
        });
      }),
    );
  });

  test("null clears a Value", async () => {
    await fc.assert(
      fc.asyncProperty(acceptedUrl, async (url) => {
        await withTable(sitesTable, async (table) => {
          const { result } = await table.apply({ type: "createRecord", values: { home: url } });
          await table.apply({
            type: "updateRecord",
            recordId: result.recordId,
            expectedVersion: result.version,
            values: { home: null },
          });

          expect((await table.read(result.recordId))["home"]).toBeNull();
        });
      }),
    );
  });

  test("round-trip fidelity: a write is rejected and changes nothing, or reads back exactly as written", async () => {
    const normalize = fieldValue.url.nullable();
    const anyInput = fc.oneof(acceptedUrl, notAUrl, urlLike, fc.constant(null));

    await fc.assert(
      fc.asyncProperty(fc.option(acceptedUrl), anyInput, async (before, input) => {
        await withTable(sitesTable, async (table, doc) => {
          const { result } = await table.apply({ type: "createRecord", values: { home: before } });
          expect(await doc.checkInvariants()).toEqual([]);
          const previous = await table.read(result.recordId);

          let rejected = false;
          try {
            await untyped(table).apply({
              type: "updateRecord",
              recordId: result.recordId,
              expectedVersion: result.version,
              values: { home: input },
            });
          } catch (error) {
            expect(issuePaths(error)).toEqual([["values", "home"]]);
            rejected = true;
          }

          const read = await table.read(result.recordId);
          if (rejected) {
            expect(read).toEqual(previous);
          } else {
            expect<unknown>(read["home"]).toBe(input);
            expect<unknown>(read["home"]).toBe(normalize.parse(read["home"]));
            if (typeof input === "string") {
              expect(["http:", "https:"]).toContain(new URL(input).protocol);
            }
          }
          expect(JSON.parse(JSON.stringify(read))).toEqual(read);
          expect(await doc.checkInvariants()).toEqual([]);
        });
      }),
    );
  });
});
