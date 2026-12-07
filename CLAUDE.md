# Working on tablecore

## Repository

TypeScript monorepo with Bun workspaces.

- `packages/schema` — `@tablecore/schema`: Zod schemas, types and code shared by client and server
- `packages/engine` — `@tablecore/engine`: SQLite, operations, queries
- `packages/tanstack-table` — `@tablecore/tanstack-table`: pure functions between TanStack Table v9 and a Table: columns, grid state to Query, result to grid options, cell edit to Operation, delete of selected Records to Batch
- `GLOSSARY.md` — domain terms
- `docs/adr/` — architecture decisions
- `docs/specs/` — guarantees (one spec each) and their tickets

## Rules

- Guarantees, not features. Do not add a capability without a written guarantee and a test that proves it.
- Work on one guarantee at a time, in the order of their numbers.
- Prove a guarantee with property tests (fast-check) through the public interface in `docs/specs/operations.md`, from the Zod schema to SQLite and back.
- Docs and code in English.
- Git Commits
  - The project must be fun - use gitmoji for git commit messages
  - Do not commit until user asks to
  - When commiting use short `Conventional Commits` specification `<type>[optional scope]: <description>`
  - Extend `Conventional Commits` types with types available gitmoji
- Documentation
  - Do not write documentation until user asks to
  - Put documentation in `docs` directory.
  - Do not write documentation in README.md
    - Except that each package has a `README.md` of one sentence and a link to the repository, nothing more
  - Do not dump context into code comments
  - Matt Pocock skill documents are permitted
- Domain-Driven Design
  - Organize sub systems into clear boundaries
  - Sub systems live in `packages`
  - Sub system must be a resonable size or significant enough to have its own package
- Coding Conventions
  - The repository applies strict rules for type-checking, linting and formatting (code quality checks)
  - Code quality checks run automatically upon commits with git hooks
  - Use Bun for package management
  - Produce idiomatic code with modern TypeScript v7 syntax
- End-to-end types: every type a client or the engine sees derives from a Zod schema in `@tablecore/schema`, `z.input` for what a caller sends and `z.output` for what it gets back. The compiler carries a Table's Fields from `createTable` through `apply` to `read`.
  - Brand ids and Names with `.brand()`. A brand comes only from `parse` or an engine result, so a plain number never stands in for an id.
  - Give each Operation its own `apply` overload, so every call gets excess-property checks and its own result type.
  - Validate with Zod at runtime as well: types guide the caller, Zod guards the engine.
  - Assert types with `as` only where a schema is derived from runtime Metadata, and once on the result of `columnsOf`, which re-types columns built for `GridFeatures` as columns for the Host application's TanStack Table v9 features.
  - Prove types in `packages/engine/test/types.test.ts` with `expectTypeOf` and `@ts-expect-error`. Tests that send invalid input on purpose go through `untyped()`.

## Agent skills

### Issue tracker

Local markdown: specs and tickets are files under `docs/specs/`. See `docs/agents/issue-tracker.md`.

### Triage labels

Default labels, recorded in each file's `Status:` line. See `docs/agents/triage-labels.md`.

### Domain docs

Single-context: one `GLOSSARY.md` at the repo root and ADRs in `docs/adr/`. See `docs/agents/domain.md`.
