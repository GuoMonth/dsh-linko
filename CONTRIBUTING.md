# Contributing

English | [中文](CONTRIBUTING.zh.md)

Linko is early and specification-driven. Design review is a contribution, not a waiting room before code.

## Before opening a change

- Read AGENTS.md, the relevant specification, and any decision record it cites.
- For a new behavior, write or update a specification before implementing it.
- Keep English and Chinese Markdown paired.
- Explain privacy, failure, resource, and compatibility consequences.
- Do not copy implementation from Rellopn/dsh-p2p-lan; see ADR 0001.

## TypeScript and verification

The development baseline follows [DeepSeek Harness v0.4.0-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.4.0-rc.1). It uses type-aware Oxlint, Vitest with forked Node workers, single-root `tsdown` packaging for Node ESM packages, and a strict shared TypeScript configuration. Package configs check Node ESM and browser DOM types against their respective runtimes.

Use `pnpm@11.28.5`, TypeScript `7.1.2`, and `tsdown`. Linko requires Node.js 24.22.3 or later within the 24.x series, or Node.js 26.13.1 or later. pnpm checks this range during installation. CI runs the full suite on both minimum versions.

- Install with `pnpm install --frozen-lockfile`. Run `pnpm fmt:check`, `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm publint` before opening a pull request.
- Place Vitest specs under `packages/<package>/tests/` as `*.spec.ts`. Test public behavior and keep process restarts, compiled entry points, and package integration covered by their smoke checks.
- Run `pnpm docs:check` for documentation and the affected smoke commands from [CI](.github/workflows/ci.yml) for changes that cross runtime boundaries.

## npm releases

Keep the root workspace private. Bump the node, group, bridge, and web manifests to the same `X.Y.Z-alpha.N` version. Build and pack from a clean checkout with `pnpm install --frozen-lockfile` and `pnpm npm:pack`. pnpm resolves the workspace dependency in the Node archive. Run `pnpm npm:smoke` to install the archives into a temporary project with npm and exercise the installed commands.

Run [npm alpha release](https://github.com/GuoMonth/dsh-linko/actions/workflows/npm-release.yml) on `main`. Leave **Publish** off to build and test downloadable tarballs. With **Publish** on, the workflow publishes the same tested archives under `alpha`, starting with Group, and checks a fresh install from npm. An interrupted run can resume from the same source version. Already published packages must match the archive integrity.

The alpha publishes four unscoped packages named `dsh-linko`, `dsh-linko-group`, `dsh-linko-bridge`, and `dsh-linko-web`. A maintainer can bootstrap the verified archives interactively with `npm publish <archive> --tag alpha` and 2FA, starting with Group. For a CI bootstrap, place a short-lived npm granular token with permission to publish new unscoped packages in **NPM_BOOTSTRAP_TOKEN** in the GitHub **npm** environment. Enable bypass 2FA for this non-interactive first publish and restrict the environment to `main`. [Unscoped publishing](https://docs.npmjs.com/creating-and-publishing-unscoped-public-packages/) · [GitHub environments](https://github.com/GuoMonth/dsh-linko/settings/environments)

Once the four packages exist, configure a Trusted Publisher for each with GitHub owner `GuoMonth`, repository `dsh-linko`, workflow `npm-release.yml`, environment `npm`, and permission to run `npm publish`. The workflow defaults to `auth=trusted` (OIDC Trusted Publishing with `--provenance`, without `NODE_AUTH_TOKEN` or `.npmrc` credentials). Select `auth=bootstrap-token` only for initial unscoped package creation or manual `dist-tag` fallback with `NPM_BOOTSTRAP_TOKEN`. [npm Trusted Publishing](https://docs.npmjs.com/trusted-publishers/)

After packing, run `node scripts/dsh-smoke.mjs 0.4.0-rc.1` to exercise the bundle in an isolated DSH Web profile. The release publishes Group, Bridge, and Web under `alpha` before the Node bundle. With `auth=trusted`, selecting **Market** publishes `dsh-linko` directly under the `latest` tag via OIDC `npm publish --tag latest --provenance` without needing a separate write token. With `auth=bootstrap-token`, **Market** runs `npm dist-tag add dsh-linko@<version> latest` after the registry smoke passes. The catalog entry targets `packages/node`. [Market catalog contribution guide](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin/blob/main/contributing.md)

## Rust toolchain

Install Rust through rustup and use `rustup update stable` to update it. `rust-toolchain.toml` selects stable and includes Rustfmt and Clippy. Keep Cargo lockfiles checked in and use `--locked` for builds and tests. [Rustup toolchains](https://rust-lang.github.io/rustup/concepts/toolchains.html)

- Build the native discovery helper with `pnpm node:discovery:build`. For helper changes, run `cargo fmt --check --manifest-path native/discovery/Cargo.toml`, `cargo clippy --locked --manifest-path native/discovery/Cargo.toml --all-targets -- -D warnings`, and `cargo test --locked --manifest-path native/discovery/Cargo.toml`.
- Run `pnpm group:mls-prototype` for the offline OpenMLS test and `pnpm node:mls-smoke` for the restartable three-node experiment. The latter needs a C compiler for bundled SQLite and OpenSSL for fixture certificates. Each Rust crate owns its own lockfile.
- For the Linux Docker discovery check, install the matching musl target using `rustup target add x86_64-unknown-linux-musl` on x64 or `rustup target add aarch64-unknown-linux-musl` on arm64. Then run `pnpm node:discovery-smoke`.

## Coding conventions

- Validate untrusted data as `unknown` at the boundary. Pass the narrowed type onward and use `satisfies` to check literals. Avoid `any`, unchecked assertions, and non-null assertions.
- Give exported functions explicit return types and let local values infer theirs. Use discriminated unions for mutually exclusive states and derive related shapes from their owning types.
- Name quantities with their units and booleans with words such as `is`, `has`, or `should`. Preserve established wire fields and database names.
- Await, return, or explicitly handle every promise. Let failures remain observable, preserve the cause when wrapping errors, and use fallbacks for values that can be absent.
- Keep related code near its callers. Extract a helper when it removes actual duplication or expresses a distinct responsibility. Use comments to document invariants, side effects, or reasoning that the types cannot convey.

Adapted from [clean-typescript](https://github.com/hikariming/anti-slop/blob/main/skills/clean-typescript/SKILL.md).

## Useful contributions

- Review the product scope and unresolved questions.
- Propose protocol fixtures and adversarial network scenarios.
- Test local-first storage and replay designs.
- Build independent DSH or non-DSH client experiments once the protocol is stable.

## Pull requests

Use a focused title and explain the observable behavior, decision records, and validation evidence. A documentation-only change should say which future implementation decision it enables.
