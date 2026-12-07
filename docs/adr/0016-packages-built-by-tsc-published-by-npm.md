# Packages are built by tsc and published by npm

`@tablecore/schema`, `@tablecore/engine` and `@tablecore/tanstack-table` ship compiled JavaScript and `.d.ts` files in `dist/`, built by TypeScript 7 (`tsc`, an exact pinned version) one module per file, with no bundling. Shipping the `.ts` sources does not work outside Bun: Node refuses to strip types from a file under `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), and a consumer's `tsc` rejects an import that ends in `.ts` (`TS5097`). Each package's `tsconfig.build.json` turns off what `@tsconfig/bun` sets for the editor (`noEmit`, `allowImportingTsExtensions`) and rewrites relative `.ts` imports to `.js` (`rewriteRelativeImportExtensions`). Inside the repository every package still resolves to its `src` with no build step, through the export condition `@tablecore/source`: the root `tsconfig.json` names it in `customConditions` for `bun check` and `bun lint`, and the `test` scripts pass it to `bun test` with `--conditions`, since `bunfig.toml` has no setting for it. The build turns the condition off, so each package compiles against the `dist/` of the packages it depends on, schema first.

A release packs each package with `bun pm pack`, which rewrites `workspace:*` to the version, and publishes the tarball with `npm publish` from GitHub Actions through npm trusted publishing (OIDC), which attaches provenance by itself. The three packages share one version, bumped together by hand, and a tag `vX.Y.Z` that matches it starts the release (`docs/releasing.md`).

## Considered Options

- Publishing the `.ts` sources: dropped, for the two errors above.
- `bun build --dts`: only on canary, and without bundling it broke relative imports in the emitted files.
- `bun publish`: rewrites `workspace:*`, but has neither trusted publishing nor provenance.
- `npm publish` from the package directory: has both, but leaves `workspace:*` in the published `package.json`.
- Changesets: leaves `workspace:*` unrewritten under Bun, and per-package versions buy nothing while the three packages change together.
- A token in `NPM_TOKEN`: a long-lived secret that trusted publishing does without.

## Consequences

- `bun test` run directly, without the `test` script, does not resolve the packages to `src`; it needs `--conditions=@tablecore/source`, or `bun run build` first.
- The `exports` of each published `package.json` still name `./src/index.ts` under `@tablecore/source`, a file the tarball does not contain; no consumer sets that condition.
- The `.d.ts` files keep their `.ts` import specifiers, which `tsc` resolves to the `.d.ts` beside them; a consumer needs no `allowImportingTsExtensions`.
- npm trusted publishing can only be configured for a package that exists, so the first publish of each package, `0.1.0`, is done by hand by the owner.
- A release depends on Bun canary as CI does (ADR 0015), and on Node 24 with npm 11.5.1 or later for trusted publishing.
