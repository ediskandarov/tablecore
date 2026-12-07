# Guarantee 16: Taken Names

Status: done

## Problem Statement

A Host application that lets End users create and rename Tables and Fields must tell them when a Name is taken, so they can pick another. tablecore refuses a taken Name with a plain `ZodError` whose only issue is a custom one with the message "This Name is already used by another Table". No class or code sets it apart from any other validation error. So a Host application checks the Name against `schema()` itself before it applies the Operation, and answers "Name is taken" from that check. The check and the Operation are two steps. When two calls at once create a Table, or a Field of one Table, with the same Name, or rename one to it, both pass the check; the engine then refuses the second, and its `ZodError` reaches the End user as a generic bad request instead of the "Name is taken" they can act on. The Document stays correct; only the refusal is wrong.

## Solution

> An Operation that would give a live Table or Field a Name another live Table of the Document, or another live Field of the same Table, holds when it runs is refused with a `NameTakenError` naming the Name, its owner and its path; the Document is unchanged.

The engine refuses a taken Name with its own error class, next to `UnknownIdError` and `ConflictError`. Since the Operations of a Document run one at a time (Guarantee 12), the check inside the Operation is the only one that cannot race; a Host application catches `NameTakenError` and needs no check of its own.

## User Stories

1. As an End user, I want to be told that a Name is taken when I create a Table with it, so that I pick another.
2. As an End user, I want to be told that a Name is taken when I add a Field with it to a Table, so that I pick another.
3. As an End user, I want to be told that a Name is taken when I rename a Table or a Field to it, so that I pick another.
4. As an End user, I want to be told that a Name is taken even when someone else took it a moment before me, so that the reason I see is the real one.
5. As an End user, I want a refused Operation to leave everything as it was, so that I can retry with another Name.
6. As an End user, I want to keep a Table's or Field's own Name when I change only its Label, so that renaming the Label is never refused.
7. As an End user, I want a Name freed by deleting a Table or Field to be free again, so that I can reuse it.
8. As an End user, I want two Tables to have Fields with the same Name, so that every Table can have its own `name` or `status`.
9. As a Host application developer, I want a taken Name refused with a `NameTakenError`, so that I answer "Name is taken" without reading messages.
10. As a Host application developer, I want `NameTakenError` to say whether the Name is taken among Tables or among the Fields of a Table, and which Table, so that I show the error in the right place.
11. As a Host application developer, I want `NameTakenError` to carry the Name and the path to it in my Operation, so that I mark the right input of my form.
12. As a Host application developer, I want the path to point into the Batch when the Operation is in one, so that I mark the right Operation of the Batch.
13. As a Host application developer, I want `NameTakenError` to be distinct from `ZodError`, `ConflictError`, `UnknownIdError` and `ClockError`, so that each maps to its own answer.
14. As a Host application developer, I want the refusal to come from the engine when the Operation runs, so that I need no check of my own that can race.
15. As a Host application developer, I want two Fields with one Name in one `createTable` to stay a `ZodError`, so that a mistake in my own input reads as one.
16. As a Host application developer, I want a stale `expectedRevision` refused before the Name is checked, so that `expectedRevision` keeps meaning "nothing in the schema changed".
17. As a Host application developer, I want an unknown Table or Field refused before the Name is checked, so that `addField` to a missing Table says the Table is missing.
18. As a Host application developer, I want an Operation of a Batch that takes a Name an earlier Operation of the same Batch took refused with `NameTakenError`, so that a Batch behaves as its Operations one after another.
19. As a Host application developer, I want an undo that would bring back a Name now taken to stay a `ConflictError` of reason `undo`, so that undo keeps its one kind of refusal.
20. As a Host application developer, I want `NameTakenError` exported by `@tablecore/engine`, so that I can test for it with `instanceof`.
21. As an engine maintainer, I want a test that runs two Operations taking one Name at once and checks the second is refused with `NameTakenError`, so that the race in the problem is proven closed.
22. As an engine maintainer, I want the model-based test to expect `NameTakenError` for a taken Name, so that the refusal is checked among renames, deletes, undo and prune.

## Implementation Decisions

### Error

- `NameTakenError` is a new error class exported by `@tablecore/engine`, shaped like `ConflictError`: it parses its payload with the `takenName` schema of `@tablecore/schema`.

  ```ts
  new NameTakenError(taken: TakenName, path?: readonly PropertyKey[])

  type TakenName = { kind: "table"; name: Name } | { kind: "field"; name: Name; tableId: TableId };
  ```

  - `taken.kind` says where the Name is taken: among the live Tables of the Document, or among the live Fields of a Table.
  - `taken.name` is the Name.
  - `taken.tableId` is that Table, for `kind: "field"` only.
  - `path` points at the Name in the Operation: `["name"]`, or `["operations", i, "name"]` inside a Batch.
  - Its message stays "This Name is already used by another Table" or "… another Field of the Table", from `takenNameMessage` of `@tablecore/schema`, which the `nameTaken` issue also uses.
  - It does not name the Table or Field that holds the Name; `schema()` shows it.

- `operations.md` lists it among the errors that are distinct from validation errors, which become five.

### Operations

- `createTable` (its own Name), `addField`, `renameTable` and `renameField` refuse with `NameTakenError` when the Name is held, when they run, by another live Table of the Document, or by another live Field of the same Table. Inside a schema Batch the state is the one the earlier Operations of the Batch left.
- Refusals come in this order: `ConflictError` of reason `revision`, checked before the input is parsed (Guarantee 6), then `ZodError` for invalid input, `UnknownIdError`, also for a link target such as `targetTableId`, then `NameTakenError`. After each, the Document is unchanged.
- Not taken, as today: a Table's or Field's own Name when it is renamed, the Name of a soft-deleted Table or Field, and a Field Name held by a Field of another Table.

### What stays

- Two Fields with one Name in one `createTable` is an error in the input itself and stays a `ZodError` at `["fields", i, "name"]`, built with `nameTaken` from `@tablecore/schema`.
- An undo that would restore a Table or Field onto a Name now taken stays a `ConflictError` of reason `undo`, touching that Name (Guarantee 5).
- Record Operations never change a Name and are untouched.

### Documents

- `operations.md` gains `NameTakenError` among the errors and a row for Guarantee 16 under **Implemented by**.
- `GLOSSARY.md` already says that a Name is unique among the live Tables of a Document, or among the live Fields of a Table, and that a Name another holds is taken.

## Testing Decisions

- A good test drives the engine through the public interface in [Operations](operations.md) on Turso: `doc.apply`, `schema()` and `checkInvariants()`. It asserts what a Host application observes, never the SQL.
- **The race**: a property test starts two Operations at once on one Document, both taking one Name: arbitrary pairs of `createTable`, `addField` to one Table, `renameTable` and `renameField`. The first applies; the second rejects with `NameTakenError` of the right `kind`, `name`, `tableId` and `path`; `schema()` equals what the first alone gives, and `checkInvariants()` is empty. Prior art: `queue.test.ts`.
- **Each Operation**: the cases in `names.test.ts` that expect a `ZodError` at `["name"]` for a taken Name expect `NameTakenError`. Examples: a rename to the own Name applies; the Name of a deleted Table or Field is free; one Field Name in two Tables is allowed; two Fields with one Name in one `createTable` stay a `ZodError`.
- **Batch**: two `createTable` with one Name in one Batch reject with `NameTakenError` at `["operations", 1, "name"]`, and the Batch leaves the Document unchanged. Prior art: `batch.test.ts`.
- **Order**: a stale `expectedRevision` with a taken Name gives `ConflictError` of reason `revision`; invalid input with a taken Name gives `ZodError`; `addField` to an unknown Table, or a Link Field to an unknown `targetTableId`, with a taken Name gives `UnknownIdError`.
- **Model-based test**: where the model expected a `ZodError` for a taken Name, it expects `NameTakenError` with its `taken` and `path`. Prior art: `model.test.ts`.
- **Undo**: an undo onto a taken Name still gives `ConflictError` of reason `undo`; existing tests keep proving it.
- The whole suite runs on Turso (Guarantee 12).

## Out of Scope

- A client-side helper that checks a Name against `schema()`: a Host application catches `NameTakenError` instead.
- Naming the Table or Field that holds the Name in the error.
- Changing the refusal of an undo onto a taken Name.
- Making Names unique without regard to case, or across Tables and Fields.

## Further Notes

- The problem was reported by a Host application that answers `NAME_TAKEN` from its own check of the schema and `BAD_REQUEST` from any `ZodError`.
- The split follows the one between `ZodError` and `UnknownIdError`: a `ZodError` means the input contradicts itself, a `NameTakenError` that it contradicts the Document as it is when the Operation runs.
- This changes the class a taken Name is refused with, so it ships in 0.2.0 with the other breaking changes.
