# Date and datetime format

Status: done
Part of: [Guarantee 1: Round-trip fidelity](../round-trip-fidelity.md)

## Question

Is a date stored as ISO `YYYY-MM-DD` text and never passed through `new Date()`? For a later datetime type: unix milliseconds (`INTEGER`) or ISO 8601 UTC (`TEXT`)?

## Answer

A date is accepted only as `YYYY-MM-DD` naming a real calendar day, years 0001–9999, and stored as that text. Full ISO date-time strings are rejected, not truncated. No value passes through `new Date()`.

Datetime is not part of Guarantee 1. When it is added: ISO 8601 UTC text `YYYY-MM-DDTHH:mm:ss.sssZ`, an input offset normalized to `Z`.
