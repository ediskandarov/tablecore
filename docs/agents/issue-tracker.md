# Issue tracker: Local Markdown

Specs and tickets for this repo live as markdown files under `docs/specs/`. Nothing is created on GitHub.

## Conventions

- A spec is one file: `docs/specs/<feature-slug>.md`
- Implementation tickets derived from a spec go one file per ticket in `docs/specs/<feature-slug>/NN-<slug>.md`, numbered from `01`
- State is recorded as a `Status:` line near the top of each file: a triage label from `triage-labels.md`, or `claimed` / `done`
- A guarantee is a spec; once its tests pass it is set to `done` and stays as the reference for that guarantee
- Comments and follow-ups append to the bottom of the file under a `## Comments` heading

## When a skill says "publish to the issue tracker"

Write the file under `docs/specs/` (creating the directory if needed). Applying a triage label means setting the `Status:` line.

## When a skill says "fetch the relevant ticket"

Read the file at the referenced path. The user will normally pass the path directly.

## Wayfinding operations

Used by `/wayfinder`.

- **Map**: `docs/specs/<effort>/map.md` (the Notes / Decisions-so-far / Fog body).
- **Child ticket**: `docs/specs/<effort>/NN-<slug>.md`, with the question in the body, a `Type:` line (`research`/`prototype`/`grilling`/`task`) and a `Status:` line (`claimed`/`resolved`).
- **Blocking**: a `Blocked by: NN, NN` line near the top. A ticket is unblocked when every file it lists is `resolved`.
- **Frontier**: open, unblocked, unclaimed tickets in `docs/specs/<effort>/`; first by number wins.
- **Claim**: set `Status: claimed` and save before any work.
- **Resolve**: append the answer under `## Answer`, set `Status: resolved`, then append a pointer (gist + link) to Decisions-so-far in `map.md`.
