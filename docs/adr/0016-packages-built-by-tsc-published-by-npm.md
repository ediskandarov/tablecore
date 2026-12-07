# Packages are built by tsc and published by npm

The three packages ship JavaScript and `.d.ts` files compiled by TypeScript 7 (`tsc`, pinned exactly) into `dist/`, one module per file, and a release publishes them with `npm publish` through npm trusted publishing after `bun pm pack` has turned `workspace:*` into the shared version. Shipping the `.ts` sources does not work outside Bun: Node refuses to strip types under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`) and a consumer's `tsc` rejects imports ending in `.ts` (`TS5097`). Bun cannot do the rest yet: `bun build --dts` was canary-only and broke relative imports without bundling, and `bun publish` has neither trusted publishing nor provenance. Inside the repository every package still resolves to its `src` through the export condition `@tablecore/source`, so nothing is built before tests.

## Considered Options

- Publishing the `.ts` sources: dropped, for the two errors above.
- `bun build --dts`: only on canary, and without bundling it broke relative imports in the emitted files.
- `bun publish`: rewrites `workspace:*`, but has neither trusted publishing nor provenance.
- `npm publish` from the package directory: has both, but leaves `workspace:*` in the published `package.json`.
- Changesets: leaves `workspace:*` unrewritten under Bun, and per-package versions buy nothing while the three packages change together.
- A token in `NPM_TOKEN`: a long-lived secret that trusted publishing does without.

## Consequences

- `bun check` and `bun lint` read `@tablecore/source` from `customConditions` in `tsconfig.json`; `bun test` needs `--conditions=@tablecore/source`, which the `test` scripts pass, since `bunfig.toml` has no setting for it. A bare `bun test <file>` does not resolve the packages; `bun run test <file>` does.
- The build turns the condition off, so each package compiles against the `dist/` of the packages it depends on, schema first.
- The published `exports` still name `./src/index.ts` under `@tablecore/source`, a file the tarball does not contain; no consumer sets that condition.
- The `.d.ts` files keep their `.ts` import specifiers, which `tsc` resolves to the `.d.ts` beside them; a consumer needs no `allowImportingTsExtensions`.
- npm trusted publishing can only be configured for a package that exists, so the first publish of each package, `0.1.0`, is done by hand by the owner (`docs/releasing.md`).
- A release depends on Bun canary as CI does (ADR 0015), and on Node 24 with npm 11.5.1 or later for trusted publishing.
