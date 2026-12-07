import { expect } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type Document,
  NameTakenError,
  openDocument,
  type Table,
  UnknownIdError,
} from "@tablecore/engine";
import {
  type CreateTableInput,
  type CreateTableResult,
  type FieldInput,
  isEngineColumn,
  type RecordId,
  type TableId,
  takenNameMessage,
  timestamp,
  type Touch,
  urlLimit,
  type ValuesOf,
  version,
} from "@tablecore/schema";
import { connect } from "@tursodatabase/database";
import fc from "fast-check";
import { ZodError } from "zod";

export const notesTable = {
  type: "createTable",
  name: "notes",
  label: "Notes",
  fields: [
    { name: "title", label: "Title", fieldType: "text" },
    { name: "body", label: "Body", fieldType: "text" },
  ],
} as const satisfies CreateTableInput;

export const testTime = timestamp.parse("2026-01-02T03:04:05.678Z");

export const testClock = () => Date.parse(testTime);

export const stamped = { created_at: testTime, updated_at: testTime };

export const withTable = async <const F extends readonly FieldInput[]>(
  op: CreateTableInput<F>,
  run: (table: Table<F>, doc: Document) => Promise<void> | void,
) => {
  const doc = await openDocument(":memory:", { clock: testClock });
  try {
    const { result } = await doc.apply(op);
    await run(await doc.table(result.tableId), doc);
  } finally {
    await doc.close();
  }
};

export const withNotes = (
  run: (table: Table<typeof notesTable.fields>, doc: Document) => Promise<void> | void,
) => withTable(notesTable, run);

export const withTempFile = async <T>(run: (path: string) => Promise<T> | T): Promise<T> => {
  const directory = mkdtempSync(join(tmpdir(), "tablecore-"));
  try {
    return await run(join(directory, "document.sqlite"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
};

export const writeRaw = async (path: string, statements: readonly string[]) => {
  const raw = await connect(path);
  try {
    for (const statement of statements) await raw.exec(statement);
  } finally {
    await raw.close();
  }
};

export const readRaw = async (path: string, queries: Record<string, string>) => {
  const raw = await connect(path, { readonly: true });
  try {
    const rows: Record<string, unknown> = {};
    for (const [key, query] of Object.entries(queries)) rows[key] = await raw.all(query);
    return rows;
  } finally {
    await raw.close();
  }
};

export const corruptDocument = <const F extends readonly FieldInput[]>(
  op: CreateTableInput<F>,
  corruption: readonly string[],
  setup: (doc: Document, result: CreateTableResult<F>) => Promise<unknown> | void = () => {},
) =>
  withTempFile(async (path) => {
    const created = await openDocument(path, { clock: testClock });
    const { result } = await created.apply(op);
    await setup(created, result);
    expect(await created.checkInvariants()).toEqual([]);
    await created.close();

    await writeRaw(path, corruption);

    const reopened = await openDocument(path, { clock: testClock });
    try {
      return { result, violations: await reopened.checkInvariants() };
    } finally {
      await reopened.close();
    }
  });

export const versionAt = (seq: number) => version.parse(seq);

export const sequentially = async <T, R>(
  items: Iterable<T>,
  run: (item: T, index: number) => Promise<R>,
): Promise<R[]> => {
  const results: R[] = [];
  for (const [index, item] of [...items].entries()) results.push(await run(item, index));
  return results;
};

export const untyped = (target: { apply(op: unknown, options?: unknown): Promise<unknown> }) =>
  target;

export const untypedOpen = (target: {
  openDocument(path: string, options?: unknown): Promise<Document>;
}) => target;

export const untypedPrune = (target: { prune(options: unknown): Promise<void> }) => target;

export const untypedQuery = (target: { query(query: unknown): Promise<unknown> }) => target;

export const issuePaths = (error: unknown) =>
  error instanceof ZodError ? error.issues.map((issue) => issue.path) : error;

export const rejectionOf = async (attempt: () => Promise<unknown>) => {
  try {
    await attempt();
  } catch (error) {
    return error;
  }
  throw new Error("expected a rejection");
};

type Taken = {
  taken: { kind: "table"; name: string } | { kind: "field"; name: string; tableId: number };
  path: readonly PropertyKey[];
  message: string;
};

export const takenOf = (error: unknown): Taken => {
  if (!(error instanceof NameTakenError)) throw error;
  const { taken, path, message } = error;
  return { taken, path, message };
};

export const tableNameTaken = (name: string, path: PropertyKey[] = ["name"]): Taken => ({
  taken: { kind: "table", name },
  path,
  message: takenNameMessage("table"),
});

export const fieldNameTaken = (
  tableId: number,
  name: string,
  path: PropertyKey[] = ["name"],
): Taken => ({
  taken: { kind: "field", name, tableId },
  path,
  message: takenNameMessage("field"),
});

export const outcomeOf = (promise: Promise<unknown>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error }),
  );

export const recordTouch = (tableId: TableId, recordId: RecordId): Touch => ({
  kind: "record",
  tableId,
  recordId,
});

export const update = async (table: Table, recordId: RecordId, values: ValuesOf) =>
  table.apply({
    type: "updateRecord",
    recordId,
    expectedVersion: (await table.read(recordId)).version,
    values,
  });

export const readOrGone = async (table: Table, recordId: RecordId) => {
  try {
    return await table.read(recordId);
  } catch (error) {
    if (error instanceof UnknownIdError) return "gone";
    throw error;
  }
};

export const snapshotOf = async (
  doc: Document,
  records: Record<string, readonly [Table, readonly RecordId[]]>,
) => ({
  schema: await doc.schema(),
  records: Object.fromEntries(
    await sequentially(Object.entries(records), async ([name, [table, ids]]) => [
      name,
      await sequentially(ids, (id) => readOrGone(table, id)),
    ]),
  ),
});

const anyCodePoints = fc.string({ unit: "binary" });

export const wellFormedText = fc.oneof(
  anyCodePoints,
  fc.constantFrom("", " ", "\t\n\r ", " 　", "é", "Å", "\u{1f600}"),
  fc.string({ unit: fc.constantFrom(" ", "\t", "\n", " ", "　") }),
);

export const textWithLoneSurrogate = fc
  .tuple(anyCodePoints, fc.integer({ min: 0xd800, max: 0xdfff }), anyCodePoints)
  .map(([before, unit, after]) => before + String.fromCharCode(unit) + after);

const notOfType = (type: "string" | "number" | "boolean") =>
  fc
    .anything({ withBigInt: true, withDate: true, withMap: true, withSet: true })
    .filter((value) => typeof value !== type && value !== null && value !== undefined);

export const nonString = notOfType("string");

const nameHead = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz");
export const nameTail = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789_");

export const validName = fc.oneof(
  fc
    .tuple(nameHead, fc.string({ unit: nameTail, maxLength: 63 }))
    .map(([head, tail]) => head + tail)
    .filter((name) => !isEngineColumn(name) && !name.startsWith("sqlite_")),
  fc.constantFrom("select", "table", "order", "group", "sqlite", "ids", "id_", "x".repeat(64)),
);

const limit = Number.MAX_SAFE_INTEGER;

export const acceptedNumber = fc.oneof(
  fc.double({ min: -limit, max: limit, noNaN: true }),
  fc.integer(),
  fc.constantFrom(0, -0, 1, -1, limit, -limit, 0.1, Number.MIN_VALUE, -Number.MIN_VALUE),
);

export const rejectedNumber = fc.oneof(
  fc.constantFrom(NaN, Infinity, -Infinity, limit + 1, -(limit + 1), 1e20, Number.MAX_VALUE),
  fc.double({ min: limit + 1, noNaN: true }),
  fc.double({ max: -(limit + 1), noNaN: true }),
);

export const nonNumber = notOfType("number");

export const nonBoolean = fc.oneof(
  fc.constantFrom(0, 1, -0, Number.NaN, "true", "false", "", "0", "1", 0n, 1n, [], {}),
  notOfType("boolean"),
);

const isRealDay = (text: string) => {
  const date = new Date(`${text}T00:00:00.000Z`);
  return (
    !text.startsWith("0000") &&
    !Number.isNaN(date.getTime()) &&
    date.toISOString() === `${text}T00:00:00.000Z`
  );
};

const pad = (value: number, length: number) => String(value).padStart(length, "0");

export const realDay = fc.oneof(
  fc
    .date({
      min: new Date("0001-01-01T00:00:00.000Z"),
      max: new Date("9999-12-31T23:59:59.999Z"),
      noInvalidDate: true,
    })
    .map((date) => date.toISOString().slice(0, 10)),
  fc.constantFrom("2024-02-29", "2000-02-29", "0004-02-29", "0001-01-01", "9999-12-31"),
);

const impossibleDay = fc.oneof(
  fc
    .tuple(
      fc.integer({ min: 0, max: 9999 }),
      fc.integer({ min: 0, max: 99 }),
      fc.integer({ min: 0, max: 99 }),
    )
    .map(([year, month, day]) => `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`)
    .filter((text) => !isRealDay(text)),
  fc.constantFrom(
    "2026-02-29",
    "2026-02-30",
    "1900-02-29",
    "2100-02-29",
    "2026-04-31",
    "2026-13-01",
    "2026-00-10",
    "2026-01-00",
    "2026-01-32",
    "0000-01-01",
    "0000-02-29",
  ),
);

const isoDateTime = fc.oneof(
  fc.date({ noInvalidDate: true }).map((date) => date.toISOString()),
  fc.constantFrom(
    "2024-02-29T00:00:00Z",
    "2024-02-29T00:00:00.000Z",
    "2024-02-29T00:00:00.000+02:00",
    "2024-02-29T23:59",
    "2024-02-29 00:00:00",
  ),
);

const otherFormat = fc.oneof(
  fc.string().filter((text) => !isRealDay(text)),
  fc.constantFrom(
    "",
    "2024-2-9",
    "24-02-29",
    "2024/02/29",
    "29.02.2024",
    "20240229",
    "+002024-02-29",
    "-000001-01-01",
    "10000-01-01",
    " 2024-02-29",
    "2024-02-29 ",
    "2024-02-29\n",
    "2024-02-29Z",
    "２０２４-０２-２９",
  ),
);

export const notADate = fc.oneof(impossibleDay, isoDateTime, otherFormat, nonString);

export const earliestReading = Date.parse("0001-01-01T00:00:00.000Z");

export const latestReading = Date.parse("9999-12-31T23:59:59.999Z");

export const validReading = fc.oneof(
  fc.integer({ min: earliestReading, max: latestReading }),
  fc.constantFrom(earliestReading, latestReading, 0, -1, 951_782_400_000),
);

export const validTimestamp = fc.oneof(
  validReading.map((reading) => new Date(reading).toISOString()),
  fc.constantFrom("2024-02-29T23:59:59.999Z", "0001-01-01T00:00:00.000Z"),
);

export const notATimestamp = fc.oneof(
  realDay,
  fc.string(),
  nonString,
  fc.constantFrom(
    "",
    "2026-01-01T00:00:00Z",
    "2026-01-01T00:00:00.0Z",
    "2026-01-01T00:00:00.000",
    "2026-01-01T00:00:00.000+00:00",
    "2026-01-01 00:00:00.000Z",
    "2026-02-30T00:00:00.000Z",
    "2026-01-01T24:00:00.000Z",
    "2026-01-01T23:60:00.000Z",
    "0000-12-31T23:59:59.999Z",
    "+010000-01-01T00:00:00.000Z",
    "-000001-01-01T00:00:00.000Z",
    " 2026-01-01T00:00:00.000Z",
    "2026-01-01T00:00:00.000z",
  ),
);

const webUrl = fc.webUrl({
  withQueryParameters: true,
  withFragments: true,
  authoritySettings: { withIPv4: true, withPort: true },
});

const longUrl = (length: number) =>
  `https://example.com/${"a".repeat(length - "https://example.com/".length)}`;

export const pinnedUrls: { accepted: readonly string[]; rejected: readonly unknown[] } = {
  accepted: [
    "http://example.com",
    "https://example.com",
    "https://example.com/path/to?query=1&b=2#part",
    "http://localhost",
    "http://localhost:3000/admin",
    "http://192.168.0.1/router",
    "http://[::1]:8080/",
    "https://bücher.de/",
    "https://пример.рф/путь",
    "HTTPS://EXAMPLE.COM",
    "HTTP://A.io",
    "https://a.io:443",
    "https://a.io\\path",
    "https://a.io/@x?u=a@b#@c",
    longUrl(urlLimit),
  ],
  rejected: [
    "",
    " ",
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "mailto:someone@example.com",
    "ftp://example.com/file",
    "file:///etc/passwd",
    "data:text/html,<p>hi</p>",
    "ws://example.com",
    "acme.io",
    "//acme.io/path",
    "http:acme.io",
    "https:/acme.io",
    "http://",
    "https://user:secret@example.com",
    "https://bank.example@evil.example/login",
    "https://:secret@example.com",
    "https://@host",
    "https://@",
    "https:///a.io",
    "https://a.io:99999",
    "https://a.io/ x",
    "https://a.io/\u00a0x",
    "https://a.io/\u2028",
    "https://a.io/\u0000",
    "https://a.io/\u0007",
    "https://a.io/\u007f",
    "https://a.io/\u0085",
    " https://example.com",
    "https://example.com\n",
    "https://exa\tmple.com",
    "https://example.com/\ud800",
    longUrl(urlLimit + 1),
    42,
    true,
    ["https://example.com"],
    { href: "https://example.com" },
  ],
};

export const acceptedUrl = fc.oneof(webUrl, fc.constantFrom(...pinnedUrls.accepted));

const withoutScheme = (url: string) => url.replace(/^https?:\/\//i, "");

export const notAUrl = fc.oneof(
  fc.constantFrom(...pinnedUrls.rejected),
  webUrl.map(withoutScheme),
  fc
    .tuple(fc.constantFrom("ftp", "ws", "wss", "file", "gopher", "irc"), webUrl)
    .map(([scheme, url]) => `${scheme}://${withoutScheme(url)}`),
  fc
    .tuple(webUrl, fc.constantFrom("@", "user@", "user:secret@", ":secret@", "a.example.com@"))
    .map(([url, credentials]) => url.replace("://", `://${credentials}`)),
  fc
    .tuple(webUrl, fc.constantFrom(" ", "\t", "\n", "\r", "\u00a0", "\u3000"))
    .map(([url, space]) => `${space}${url}${space}`),
  fc
    .tuple(
      webUrl,
      fc.nat(),
      fc.constantFrom(" ", "\t", "\n", "\u0000", "\u001f", "\u007f", "\u0085", "\u00a0", "\u2028"),
    )
    .map(([url, at, character]) => {
      const index = "https://".length + (at % (url.length - "https://".length + 1));
      return url.slice(0, index) + character + url.slice(index);
    }),
  fc
    .tuple(webUrl, fc.integer({ min: 0xd800, max: 0xdfff }))
    .map(([url, unit]) => `${url}/${String.fromCharCode(unit)}`),
  fc
    .tuple(webUrl, fc.integer({ min: 1, max: 1000 }))
    .map(([url, extra]) => `${url}#${"x".repeat(urlLimit + extra)}`),
  fc.string().filter((text) => !/^\s*https?:/i.test(text)),
  nonString,
);

const urlFragment = fc.constantFrom(
  "a.io",
  "bücher.de",
  "[::1]",
  "@",
  "user:pw@",
  ":443",
  ":99999",
  "/",
  "//",
  "\\",
  "?q=a@b",
  "#@",
  "%20",
  " ",
  "\t",
  "\n",
  "\u0000",
  "\u007f",
  "\u0085",
  "\u00a0",
  "\u2028",
  "\ud800",
);

export const urlLike = fc
  .tuple(
    fc.constantFrom("https://", "http://", "HTTP://", "https:", "ftp://", ""),
    fc.array(urlFragment, { maxLength: 6 }),
  )
  .map(([scheme, fragments]) => scheme + fragments.join(""));

const letters = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"];
const alphanumerics = [...letters, ..."0123456789"];

const localPart = fc
  .tuple(
    fc.string({ unit: fc.constantFrom(...alphanumerics, "_", "'", "+", "-", "."), maxLength: 20 }),
    fc.constantFrom(...alphanumerics, "_", "+", "-"),
  )
  .map(([head, last]) => head + last)
  .filter((local) => !local.startsWith(".") && !local.includes(".."));

const domainLabel = fc
  .tuple(
    fc.constantFrom(...alphanumerics),
    fc.string({ unit: fc.constantFrom(...alphanumerics, "-"), maxLength: 15 }),
  )
  .map(([head, tail]) => head + tail);

const topLevelDomain = fc.string({ unit: fc.constantFrom(...letters), minLength: 2, maxLength: 8 });

export const pinnedEmails: { accepted: readonly string[]; rejected: readonly unknown[] } = {
  accepted: [
    "someone@example.com",
    "first.last@example.co.uk",
    "first+tag@example.com",
    "o'brien@example.ie",
    "under_score-dash@sub.example-domain.org",
    "UPPER@EXAMPLE.COM",
    "1234@example.museum",
  ],
  rejected: [
    "",
    " ",
    "someone",
    "someone@",
    "@example.com",
    "someone@example",
    "someone@localhost",
    "someone@example.c",
    "someone@example.com.",
    "some one@example.com",
    " someone@example.com",
    "someone@example.com\n",
    ".someone@example.com",
    "some..one@example.com",
    "someone.@example.com",
    "a@b@example.com",
    '"quoted"@example.com',
    "someone@[192.168.0.1]",
    "someone@-example.com",
    "jörg@example.com",
    "someone@bücher.de",
    "mailto:someone@example.com",
    "someone@example.com\ud800",
    42,
    true,
    ["someone@example.com"],
  ],
};

export const acceptedEmail = fc.oneof(
  fc
    .tuple(localPart, fc.array(domainLabel, { minLength: 1, maxLength: 3 }), topLevelDomain)
    .map(([local, labels, tld]) => `${local}@${[...labels, tld].join(".")}`),
  fc.constantFrom(...pinnedEmails.accepted),
);

export const notAnEmail = fc.oneof(
  fc.constantFrom(...pinnedEmails.rejected),
  acceptedEmail.map((email) => email.replace("@", "")),
  acceptedEmail.map((email) => `${email}@${email}`),
  fc
    .tuple(acceptedEmail, fc.constantFrom(" ", "\t", "\n", " "))
    .map(([email, space]) => `${space}${email}`),
  fc
    .tuple(acceptedEmail, fc.integer({ min: 0xd800, max: 0xdfff }))
    .map(([email, unit]) => `${String.fromCharCode(unit)}${email}`),
  fc.string().filter((text) => !text.includes("@")),
  nonString,
);
