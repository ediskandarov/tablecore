# Guarantee 10: Constrained text types

Status: ready-for-agent

## Problem Statement

End users keep websites and e-mail addresses in their Tables. Today a Host application can only store them as text Fields, so any string goes in: `acme.io` without a scheme, `javascript:alert(1)`, a phone number in the e-mail column. Each client has to validate on its own, an import or a second Host application skips it, and another host opening the Document sees plain text and loses what the Field means. On reading, a Host application gets a bare `string` for an e-mail, a link and a date alike, so its own code can pass a title where an address is expected.

## Solution

> A url or email Field accepts exactly the strings its documented rule accepts and reads them back unchanged; any other input is rejected and changes nothing.

`url` and `email` are new Field types. They restrict the Values a Field accepts, so they live in the engine; how a Value is shown stays with the Host application. Reads carry the type: a url Value reads as `Url`, an email Value as `Email`, and a date Value as `CalendarDate`, while writes still take a plain string.

## User Stories

1. As an End user, I want a website Field to accept only real web links, so that every link in it opens.
2. As an End user, I want an e-mail Field to accept only e-mail addresses, so that messages reach someone.
3. As an End user, I want a link with a username and password before the host refused, so that nobody plants a link that looks like my bank's.
4. As an End user, I want a link to my local network or an address with my language's letters accepted, so that real links I use are not refused.
5. As an End user, I want what I entered read back exactly, so that the engine never rewrites my link or address.
6. As an End user, I want to clear a url or email Field, so that a wrong value can be removed.
7. As a Host application developer, I want to create url and email Fields with `createTable` and `addField` like any other Field type, so that I learn nothing new.
8. As a Host application developer, I want `schema()` to show `url` and `email` as the Field type, so that I can render a link or a `mailto:`.
9. As a Host application developer, I want an invalid url or email rejected with a `ZodError` at the Field's path, so that I can show the End user what is wrong.
10. As a Host application developer, I want an empty string rejected for url and email, so that "no value" is always `null`.
11. As a Host application developer, I want `recordSchema()` to carry the url and email rules, so that I validate a form before sending it.
12. As a Host application developer, I want to write url, email and date Values as plain strings, so that a form needs no extra parsing.
13. As a Host application developer, I want reads to type url, email and date Values as `Url`, `Email` and `CalendarDate`, so that my own functions can demand a checked value and a title never passes for an address.
14. As a Host application developer, I want every accepted and rejected form written down, so that I can tell End users the rules.
15. As an engine maintainer, I want property tests that pin the rules, so that a Zod upgrade that changes what is accepted fails the build instead of the data.

## Implementation Decisions

### Field types

- `fieldType` gains `url` and `email`. They take no extra settings and appear in `createTable`, `addField` and `schema()` like `text`.
- Changing the Field type of an existing Field is still not an Operation.

### Rules and Normalization

- **url**: Zod's `z.url()` restricted to the `http` and `https` protocols, plus the engine's own checks:
  - a non-empty host;
  - no whitespace or control character anywhere;
  - at most 2048 characters;
  - no `@` before the host, so no username or password, not even empty ones.

  So `localhost`, IP addresses and hosts with non-ASCII letters are accepted. Zod's `z.httpUrl()` is not used, because it rejects those and accepts credentials.

- **email**: Zod's standard `z.email()`, with no further rule.
- **Normalization**: identity for both. The Value is stored and read back exactly as written. `""` is rejected, and `null` clears the Field. Nothing is trimmed, lowercased or canonicalized.
- Both rows go into Guarantee 1's Normalization table, with examples of accepted and rejected input.
- Reads of url and email Values never check these rules again, so a Value written under an older rule stays readable. `checkInvariants()` does check them, so a rule that changed fails the build instead of the data.

### Storage

- Both are stored as `TEXT` in the Field's Column, like `text` and `date`. The existing storage-class and record-conformance checks cover them.

### Types

- The Zod schemas of `url`, `email` and `date` Values are branded on output only: `Url`, `Email`, `CalendarDate`. `z.input` stays `string`, so `createRecord` and `updateRecord` take plain strings, and `read()` and `recordSchema()` output carry the brands. At runtime every Value is still a string.
- `operations.md` lists the new Field types and the brands.

## Testing Decisions

- Test through the public interface ([Operations](operations.md)): `doc.apply`, `table.apply`, `read`, `schema()`, `recordSchema()`, `checkInvariants()`, like Guarantee 1's per-type tests (prior art).
- **Rules**: one property test per type. For any generated input, either the write is rejected with a `ZodError` at `["values", <Field Name>]` and the Record is unchanged, or the Value reads back exactly as written.
- **Pinned examples**: fixed accepted and rejected cases for each rule:
  - accepted: `http` and `https`, a path and a query, `localhost`, an IP address, a host with non-ASCII letters;
  - rejected: other protocols, `javascript:`, a missing scheme, `""`, credentials, more than 2048 characters, non-strings.

  A Zod upgrade that changes any of them fails the build.

- **Schema**: `createTable` and `addField` with `url` and `email` show up in `schema()`; `recordSchema()` accepts and rejects the same inputs as the engine.
- **Types**: `types.test.ts` proves that writes take `string` and that reads give `Url`, `Email` and `CalendarDate`, and rejects a plain string where a branded Value is required, with `@ts-expect-error`.

## Out of Scope

- A date-time Field type with a time zone: Guarantee 11 ([zoned-datetime](zoned-datetime.md)).
- A point on a map, and other Values made of several parts.
- Phone numbers: their normalization needs a library of numbering plans.
- Types that only change how a Value is shown (currency, percent, rich text): the Host application's concern, or Field options later.
- Changing the Field type of an existing Field, for example text to email.
- Canonicalizing links or addresses: a Host application may do it before writing.
