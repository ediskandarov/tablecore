# Guarantee 4: Schema conformance

Status: done

## Problem Statement

A Host application changes the schema while Records already exist: it adds, renames and deletes Fields and Tables. After such a change it needs every Record it reads to match the schema it now sees, and it needs to validate input on the client with exactly the rules the engine applies. A Table handle that keeps the old schema, or a client schema that drifts from the engine's, lets a Value land in the wrong Field or a valid write fail.

## Solution

> Every Record at any moment passes the Zod schema derived from the current Metadata.

"Any moment" means after every Operation, accepted or rejected, and after the Document is closed and opened again. The Record schema is derived at runtime from Metadata by one function, `recordSchemaOf`, in `@tablecore/schema`; the engine and the client use the same function, so they accept and reject the same Values.

## User Stories

1. As a Host application developer, I want every Record I read to pass the Table's current `recordSchema()`, so that I never handle a Record shaped by an older schema.
2. As a Host application developer, I want to derive a Record schema on the client from `schema()` and have it agree with the engine's, so that client-side validation never contradicts the engine.
3. As a Host application developer, I want a Table handle to follow schema changes made after I opened it, so that I do not reopen Tables after every change.
4. As a Host application developer, I want Records to keep conforming after the Document is closed and opened again, so that conformance does not depend on in-memory state.
5. As a Host application developer, I want existing Records to have no Value in a newly added Field, so that they conform without a default I did not choose.
6. As an engine maintainer, I want `checkInvariants()` to check every Record of every live Table, so that tests see all Records without a listing operation.

## Implementation Decisions

- **Every Record**: `checkInvariants()` reports a `recordConformance` violation for each row of a live Table that does not decode or does not pass that Table's `recordSchema()`. Its shape is `{ invariant: "recordConformance", tableId, recordId, issues }`. No listing operation is added.
- **Live only**: Records of soft-deleted Tables and Values in soft-deleted Columns are outside the check. Physical tables and Columns that Metadata does not describe are Guarantee 2's invariant. A live Table missing a Column that Metadata describes cannot be read; Guarantee 2's `physicalSchema` reports it and its rows are not checked.
- **Current Metadata**: a Table handle reads Metadata on every call to `apply`, `read` and `recordSchema()`; Guarantee 2 implements this, this guarantee proves it. A write against a renamed Field fails validation; protecting a stale client from writing into a Field that took another's Name is `expectedRevision` in Guarantee 6.
- **Types are a snapshot**: `Table<F>` records the Fields when the handle was typed; the compiler cannot follow a later schema change. Zod at runtime is the truth. After changing the schema, a host takes a handle again from a fresh `TableId`, or from `schema()` with Fields typed by Name only.
- **One derivation**: `recordSchemaOf(fields)` and `valuesSchemaOf(fields)` in `@tablecore/schema` are the only places a Record schema is built from Metadata.

## Testing Decisions

- One property test generates sequences of schema Operations, Record Operations, rejected Operations and "close and open the Document again" steps on a temporary file.
- After every step: `checkInvariants()` is empty, including `recordConformance`; every known Record read through `read` passes both `table.recordSchema()` and `recordSchemaOf` applied to that Table's Fields from `schema()`.
- A second property test checks that `recordSchemaOf` on the client and `table.recordSchema()` accept and reject the same generated Values for any generated set of Fields.
- Tests use only the public interface; prior art is the round-trip property tests of Guarantee 1.

## Out of Scope

Changing a Field's type, Field options and Links. Protection against stale schemas (`expectedRevision`) is Guarantee 6; the schema Operations themselves and the physical schema are Guarantee 2.
