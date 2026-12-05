# Guarantee 2: Schema conformance

Status: needs-triage

> Every Record at any moment passes the Zod schema derived from the current Metadata.

Zod holds static schemas for the engine's contract (Operations, Field options); Record schemas are derived at runtime from Metadata, so client and engine validate with the same rules.
