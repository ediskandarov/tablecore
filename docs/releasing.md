# Releasing

The three packages, `@tablecore/schema`, `@tablecore/engine` and `@tablecore/tanstack-table`, share one version and are published together (ADR 0016).

## First publish of 0.1.0 (once, by hand)

npm trusted publishing can only be configured for a package that exists, so the owner publishes `0.1.0` from a clean checkout of `main`:

```sh
npm login                     # as ediskandarov, with 2FA
bun install --frozen-lockfile
bun run verify
bun run build
mkdir -p /tmp/tablecore-release
(cd packages/schema && bun pm pack --destination /tmp/tablecore-release)
(cd packages/engine && bun pm pack --destination /tmp/tablecore-release)
(cd packages/tanstack-table && bun pm pack --destination /tmp/tablecore-release)
npm publish /tmp/tablecore-release/tablecore-schema-0.1.0.tgz
npm publish /tmp/tablecore-release/tablecore-engine-0.1.0.tgz
npm publish /tmp/tablecore-release/tablecore-tanstack-table-0.1.0.tgz
git tag v0.1.0 && git push origin v0.1.0
```

Publish in this order: the engine and the adapter depend on the schema. This first publish carries no provenance. The Release workflow skips a version already on npm, so pushing the `v0.1.0` tag afterwards only creates its GitHub Release.

## Trusted publishing (once per package)

For each of the three packages, on npmjs.com under **Settings → Trusted publishing**, add a GitHub Actions publisher with organization or user `ediskandarov`, repository `tablecore` and workflow filename `release.yml`. With npm 11.15.0 or later the same can be done from the terminal:

```sh
npm trust github @tablecore/schema --file release.yml --allow-publish
npm trust github @tablecore/engine --file release.yml --allow-publish
npm trust github @tablecore/tanstack-table --file release.yml --allow-publish
```

Then, under **Settings → Publishing access**, require two-factor authentication and disallow tokens, so only the workflow can publish.

## Later releases

1. Set `version` to `X.Y.Z` in `packages/schema/package.json`, `packages/engine/package.json` and `packages/tanstack-table/package.json`.
2. Commit on `main` as `🔖 release: vX.Y.Z`.
3. Tag and push the tag:

   ```sh
   git tag vX.Y.Z
   git push origin main vX.Y.Z
   ```

The Release workflow (`.github/workflows/release.yml`) runs `bun run verify`, fails unless the tag is `v` followed by the version of all three packages, builds, packs and publishes them in order with provenance, and creates the GitHub Release with generated notes. A package whose version is already on npm is skipped, so if a release fails halfway, re-running the workflow for the same tag publishes the rest.
