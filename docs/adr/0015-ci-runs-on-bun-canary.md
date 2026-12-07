# CI runs on Bun canary

GitHub Actions installs the moving `canary` build of Bun, not a pinned version, because `bun run verify` needs `bun lint`, which no stable Bun has yet (the latest stable, 1.4.5, has `bun check` and `bun fmt` but not `bun lint`). `oven-sh/setup-bun` cannot install an exact canary build, only the moving tag. Every run prints `bun --revision`, so a failure names the build it ran on. When `bun lint` reaches a stable release, CI and local work move to that version, pinned in `.bun-version`, and this decision is superseded.

## Considered Options

- Stable Bun pinned in `.bun-version`, with lint left to the pre-commit hook: dropped, because CI would no longer run the same `verify` as a developer.
- A canary binary we host ourselves, given to `bun-download-url`: fully reproducible, but someone has to host and update it by hand.

## Consequences

- CI can turn red from a change in Bun alone, with no commit in this repository; `bun upgrade --canary` reproduces it locally.
- The nightly deep run doubles as an early warning of Bun regressions.
