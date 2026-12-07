# Guarantee 11: Date-time with a time zone

Status: needs-triage

Decisions from the grilling of Guarantee 10, kept here until this Guarantee is specified.

## Decisions

- **Field type**: `datetime`, a moment together with the time zone it belongs to, so that people see where an event happens.
- **Value**: an RFC 9557 string with an offset and an IANA time zone, for example `2026-03-01T14:00+03:00[Europe/Moscow]`. Both the offset and the zone are required. Seconds and fractions are optional, and the Value is stored and read back exactly as written.
- **Rejected**: a missing offset or zone, an unknown zone, an offset that does not match the zone at that local time, and a local time that does not exist (a daylight-saving gap). An ambiguous local time (a repeated autumn hour) is resolved by its offset.
- **Validation**: the full check uses `Temporal.ZonedDateTime` and runs only in the engine. The schema shared with the browser checks only the format (an offset and a `[Zone]` present), so a client needs no `Temporal` support.
- **Time-zone data updates**: reads never check Values again, so a Value stays readable after a zone's rules change. Property tests use zones with stable rules (`UTC`, `Asia/Tokyo`, `Europe/Moscow`).
- **Type**: reads give a branded `ZonedDateTime`, which is a string at runtime. Writes take a plain string.
- **Out of scope**: equality and sorting by moment. Two Values naming the same moment in different zones are different Values. Sorting by moment comes with queries.

## Comments

- 2026-12-07: deferred. Guarantees 12–14 went ahead of it; its number is kept. Questions to grill before specifying, raised since Guarantees 12–14:
  - Queries (Guarantee 13): which filter operators a datetime Field gets, and how it sorts. Its strings do not sort by moment across offsets: `10:00+03:00` is earlier than `08:00+00:00`.
  - Turso (ADR 0014): comparing by moment in SQL without registered functions, either with SQLite date functions on the part before `[Zone]` or with a UTC key the engine writes; both to be checked on Turso.
  - TanStack Table adapter (Guarantee 14): the column's `filterFn` and `sortingFn`, and the shape of its filter value.
