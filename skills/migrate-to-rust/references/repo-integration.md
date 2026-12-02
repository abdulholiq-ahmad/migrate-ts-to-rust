# Repository Integration for a Rust Port

How to place, build, flag and roll out a Rust crate inside an existing TypeScript / JavaScript repository
(single package or monorepo). Always read the target repository's own contribution rules first; where they
conflict with this page, they win.

## 1. Where the crate lives

- **No new top-level folder per feature.** Put the crate inside the package that owns the domain.
- **Port the owner, not a copy.** If the repo already has one module that owns a capability (geocoding, date
  math, parsing, pricing), port that module and delete the TS version after rollout. Two implementations of
  the same thing drift apart.
- **Shared contracts stay declared once.** If TS types describe a wire format, the Rust structs mirror them.
  Pick the single source of truth (generate TS from Rust with `ts-rs`/`specta`, or hand-write Rust from TS)
  and test round-trips against fixtures so a rename cannot slip through silently.
- **A new deployable** (a Rust service, a new job) is a bigger decision than a library: write down why a
  napi addon or WASM module inside the existing package cannot do the job (an ADR or RFC), and who is on call.

Suggested layout:

```
packages/<lib>/
  package.json              # gains scripts: build:native, test:native
  src/                      # TypeScript: the public API stays here, unchanged
  native/
    Cargo.toml              # [workspace] members = ["core", "node"]
    rust-toolchain.toml     # pin the toolchain
    core/                   # #![forbid(unsafe_code)]: pure logic, no I/O frameworks
      Cargo.toml
      src/lib.rs
      tests/fixtures/*.jsonl
    node/                   # napi-rs bindings: thin, convert types, call core
      Cargo.toml
      src/lib.rs
      build.rs
```

Splitting `core` from `node` keeps the macro-generated `unsafe` of the bindings away from the logic, so the
core can forbid `unsafe` outright and be reused by a CLI or a WASM build later.

## 2. Build wiring

- Add `build:native` and `test:native` scripts to the package's `package.json` so the repo's existing task
  runner (npm/pnpm/yarn workspaces, Nx, Turborepo, Rush) drives them:

  ```json
  "build:native": "cd native && cargo build --release -p <lib>-node",
  "test:native": "cd native && cargo test --all-targets && cargo clippy --all-targets -- -D warnings"
  ```

  Wire `build:native` into `build` only when Cargo is guaranteed in CI and in developer images. Otherwise keep
  it a separate step and load the addon **optionally** (section 4), so a missing binary never breaks a TS build.
- Do not commit `target/` or built `.node` files. Commit `Cargo.lock` for addons and binaries.
- CI: `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` on every PR, and a build
  matrix for the platforms you ship (linux x64/arm64, gnu or musl, darwin, windows). `napi-rs` ships a template
  for prebuilt per-platform packages.
- Containers: the image must contain the `.node` for **its** platform and libc. Build in a multi-stage
  Dockerfile and copy only the artifact. Never ship build tooling or schema-migration tooling in a runtime image.
- Formatting: Prettier does not format Rust; use `cargo fmt`.

## 3. Engineering principles for the port

| Principle                              | In practice                                                                                                  |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| One implementation per capability      | Replace the TS module behind the same API; delete it after rollout. No `*_v2` next to it                      |
| Layers stay separate                   | Core crate = business logic with no I/O. Binding crate = transport. A function does not parse, decide, persist and notify |
| Data access in one place               | If the port needs a database, a store module owns that collection/table. Prefer keeping DB access in the TS repository layer and passing plain data into the pure Rust core |
| Network access in one place            | Rust code does not call vendors ad hoc: one client module per upstream with timeout, retries and a breaker   |
| Dependencies are passed in             | The core takes inputs (and pools/clients if any) as parameters; it does not read env vars or open connections |
| Shared tables exist once               | Reference data (codes, zones, rates) is generated from, or tested against, its single source, never hand-copied into Rust |
| One cache per data set                 | Do not add an in-process cache in Rust for data something else already caches                                |
| Observability stays in the host        | The Rust side returns data and typed errors; the TS host logs and records metrics. A standalone binary uses `tracing` with the log format your pipeline expects. Keep metric label cardinality low |
| Secrets never in the crate or fixtures | Fixtures are sanitised; configuration arrives from the host                                                   |

## 4. Rollout

1. **Feature flag.** Gate the Rust path behind a flag in whatever system the repo uses (LaunchDarkly, Unleash,
   Flipt, env var). Register it wherever the repo registers flags; mark it temporary.
2. **Optional load with fallback.** The TS wrapper loads the addon defensively and falls back to TypeScript:

   ```ts
   let native: NativeApi | null = null
   try { native = require('../native/index.node') } catch { /* fall back to TypeScript */ }
   export const scoreLoad = (input: ScoreInput) => (native && flagOn() ? native.scoreLoad(input) : scoreLoadTs(input))
   ```

   Log once at startup which implementation is active.
3. **Shadow mode.** Run both, **return the TS result**, compare, and log a mismatch with a small, sampled,
   PII-free input. Count mismatches in a low-cardinality metric. The cost is the sum of both, so sample
   (for example 1 to 10 percent) on hot paths.
4. **Promote** when mismatches are zero across a window that covers real traffic shapes. Keep TS as the instant
   fallback for a while.
5. **Retire** the TS implementation and the flag in a follow-up change.
6. **Rollback** is flipping the flag off. Write that sentence in the PR.

## 5. Pull request hygiene

- Small PRs: scaffold plus fixtures first, then one module per PR for a large port; each PR keeps TS working.
- Branch from the latest default branch; follow the repo's commit and PR conventions.
- PR description: the benchmark table from `migration_report.md`, accepted divergences, flag name, rollback line.
- Review the TypeScript glue like any other code (error handling, logging, timeouts), and have someone who
  operates the service look at changes to hot production paths.
