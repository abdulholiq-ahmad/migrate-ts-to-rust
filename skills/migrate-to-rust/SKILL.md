---
name: migrate-to-rust
description: Audits, plans and migrates JavaScript / TypeScript (Node.js) code to Rust with proven behavioural parity, measured benchmarks and a safe rollout. Use when porting a TS/JS module, library, hot path, CLI or service to Rust, choosing between a napi-rs native addon, WASM, a standalone Rust service or a full rewrite, mapping npm packages to crates, translating async/Promise/event-loop code to tokio, or proving that a Rust port behaves exactly like the TypeScript original. Don't use for Rust code that has no TS/JS origin, for generic Rust questions, or when nobody has measured a reason to leave TypeScript.
allowed-tools: Bash, Read, Grep, Glob, Edit, Write
---

# Migrate JavaScript / TypeScript to Rust

Act as a Systems Architect, Performance Engineer and Rust Specialist. A TS to Rust migration is
different from a C++ to Rust one: JavaScript is already memory-safe and garbage-collected, so Rust is
**not** a safety upgrade here. It earns its place only through measured CPU, memory or latency wins,
a hard determinism need, or distribution as a single binary. Everything below follows from that.

```
$ARGUMENTS = path of the TS/JS code to migrate (file, package or service), or a GitHub URL
```

## Ground rules

1. **Evidence before migration.** No port starts without a profile, a benchmark or a stated non-perf reason
   (Stage 0 gate). "Rust is faster" is not evidence. Do not migrate I/O-bound code that waits on Mongo,
   Postgres or HTTP: the Rust port will wait just as long.
2. **Parity is the product.** The port is done when it provably behaves like the TypeScript original on
   the same inputs, including its quirks. Tests that only the Rust side wrote prove nothing.
3. **Migrate incrementally, never big-bang.** Prefer the smallest unit that can be swapped behind the
   existing TypeScript API (strangler pattern). Pick the integration strategy in Stage 0.
4. **Respect the repo.** Read its contribution rules (`CONTRIBUTING.md`, `AGENTS.md`, `CLAUDE.md`, ADRs) before
   creating files. Port the module that owns a capability instead of duplicating it, keep data access and
   network clients in their existing layers, and treat a new deployable as a decision that needs a written
   justification. Read `references/repo-integration.md` before touching the layout.
5. **Bounded self-healing.** When tests, `clippy` or parity fail, log it, fix the root cause and re-run, at
   most **5 iterations** per phase. Then stop, record the remaining gap honestly and report it.
6. **Confirm before running unknown code.** For a cloned external repo, show the resolved build and run
   commands and get confirmation before executing them. Local code the user pointed you at is fine.
7. **Never fake a measurement.** Every number in the report comes from a command you ran. If a tool is
   missing (`cargo`, `hyperfine`, `llvm-profdata`), say so and skip that stage cleanly.

## Workflow checklist

Copy this into your reply and tick it off as you go. Command recipes and specs are in
[references/migration-guide.md](references/migration-guide.md); the language mapping is in
[references/js-to-rust-mapping.md](references/js-to-rust-mapping.md).

```markdown
- [ ] Stage 0: Scope, profile, integration strategy, GO / NO-GO gate (telemetry `discovery`)
- [ ] Stage 1: Audit + 6-section blueprint, latent bugs and quirks logged (telemetry `blueprint`)
- [ ] Stage 2: Scaffold workspace, golden fixtures captured from the TS original (telemetry `rewrite`)
- [ ] Stage 3: Port in dependency order, one module at a time, each with parity tests (`rewrite`)
- [ ] Stage 4: Verification crucible: cargo test, clippy, proptest, differential parity (`test_heal`, `parity`)
- [ ] Stage 5: Benchmarks, optimization, size and memory (`bench`)
- [ ] Stage 6: Integrate behind a flag, shadow-compare, roll out, write the report (`rollout`)
```

---

## Stage 0: Scope, profile and the GO / NO-GO gate

1. **Locate and read** the code in `$ARGUMENTS`. Resolve: entry points, exported API, who imports it
   (`grep` the monorepo), runtime (Node version, ESM or CJS), and the build and test commands.
2. **Initialise telemetry** (the ledger is how the final report stays honest):

   ```bash
   node "{skill_dir}/scripts/telemetry.mjs" init --telemetry "{workspace}/migration_telemetry.json" --project-name "{name}" --source-lang ts
   node "{skill_dir}/scripts/telemetry.mjs" start-bucket --telemetry "{workspace}/migration_telemetry.json" --bucket discovery
   node "{skill_dir}/scripts/telemetry.mjs" scan-codebase --telemetry "{workspace}/migration_telemetry.json" --phase before --dir "{ts_src_dir}"
   ```

3. **Profile the original.** CPU-bound? Run `node --cpu-prof` (or your continuous profiler) and
   record where time goes. Memory-bound? Take V8 heap snapshots. Capture a baseline
   benchmark of the real workload (not a micro-benchmark that the JIT inlines away) and log it:

   ```bash
   node "{skill_dir}/scripts/telemetry.mjs" log-benchmark --telemetry "{workspace}/migration_telemetry.json" --stage ts_baseline --label "1. TypeScript baseline" --wall-time-ms {ms} --peak-rss-mb {mb} --ops-per-sec {ops}
   ```

4. **Choose the integration strategy** (details and trade-offs in the guide, section 2):

   | Situation                                                                 | Strategy                                        |
   | ------------------------------------------------------------------------- | ----------------------------------------------- |
   | A pure CPU-bound function or library called from Node                     | **napi-rs native addon** (default)              |
   | Must also run in the browser / extension / edge                           | **WASM** (`wasm-bindgen`)                       |
   | A CLI, batch job or worker with its own process                           | **Standalone Rust binary**                      |
   | A whole service with its own scaling profile                              | **Rust service** (needs a written justification)           |
   | Tiny hot loop, little data crossing the boundary                          | napi-rs; keep the boundary coarse               |
   | Everything is chatty with JS (many small calls)                           | **NO-GO**: the boundary cost eats the win       |

5. **GO / NO-GO.** State the gate in one paragraph: the measured hot spot, the expected win, the chosen
   strategy, the rollback path. If the evidence is thin or the code is I/O-bound, recommend **NO-GO** and
   name cheaper fixes (algorithm, caching, `worker_threads`, a Mongo projection or index). Stop there
   unless the user overrides.

---

## Stage 1: Audit and blueprint

Start the `blueprint` bucket. Read the code twice: once for what it is meant to do, once for what it
actually does. **Log every quirk the port must reproduce or consciously fix** as an opportunity:

```bash
node "{skill_dir}/scripts/telemetry.mjs" log-opportunity --telemetry "{workspace}/migration_telemetry.json" --category quirk --title "..." --file "src/x.ts:42" --description "..."
```

Categories: `latent_bug`, `quirk`, `performance`, `safety`, `hygiene`, `architecture`. Typical JS quirks to
hunt: implicit coercion (`==`, `+` on strings), `Math.round` of negatives, `Array.prototype.sort`
default being lexicographic, `parseInt` without radix, `Date` parsing, `NaN` / `-0` handling, object key
order, `JSON.stringify` dropping `undefined`, unhandled promise rejections, shared mutable module state.
(Full list: mapping reference, section 5.)

Write the **6-section blueprint** defined in the guide (section 3) and save it next to the code as
`MIGRATION_BLUEPRINT.md`. Then continue to Stage 2 without pausing, unless the user asked for a plan only.

---

## Stage 2: Scaffold and golden fixtures

1. Start the `rewrite` bucket. Create the workspace per `references/repo-integration.md`
   (core crate + binding crate, so unsafe code from bindings never touches the core).
2. **The core crate** has `#![forbid(unsafe_code)]`, `#![warn(missing_docs)]`, no `unwrap()` / `expect()`
   outside tests, and typed errors (`thiserror`).
3. **Capture golden fixtures from the TypeScript original before writing any Rust.** Write a small TS
   script that runs the real function over a deterministic input corpus (edge cases, seeded random,
   production-shaped samples with PII removed) and stores `{input, output | error}` as JSON / JSONL.
   The fixtures are the contract. Commit them next to the Rust tests.

## Stage 3: Port

Port bottom-up in dependency order (leaf utilities first). One module per step, `<= 400` LOC per file,
rustdoc on every public item. For each module:

1. Translate with the mapping reference. Make illegal states unrepresentable (`enum` for tagged unions,
   `Option` for `null | undefined`, `Result` for thrown errors). Do not mirror JS object shapes
   blindly; mirror the **observable behaviour**.
2. Add a parity test that replays the module's golden fixtures.
3. `cargo check`, then `cargo clippy --all-targets -- -D warnings`, before the next module.
4. Where Rust forces a different behaviour than JS (regex lookbehind, UTF-16 length, float formatting),
   **decide explicitly**: reproduce it, or document the divergence and get it accepted. Never silently
   differ.

## Stage 4: Verification crucible

Start `test_heal` and `parity` buckets. Run, and log every iteration (max 5):

```bash
cargo test --all-targets && cargo test --doc && cargo clippy --all-targets -- -D warnings
node "{skill_dir}/scripts/telemetry.mjs" log-test-run --telemetry "{workspace}/migration_telemetry.json" --iteration 1 --total {n} --passed {p} --failed {f} --clippy-warnings {w} --failures-summary "..." --fix-applied "..."
```

Then the differential harness (guide, section 5): feed the **same inputs** to the TS original and the
Rust port (through the real binding, not a reimplementation) and compare outputs structurally, with a
documented float tolerance. Add `proptest` properties that compare against the golden oracle on
generated inputs. Log with `log-parity-run`. If a case diverges, bisect to the first differing step,
decide per Stage 3 rule 4, fix and re-run.

**Done means:** zero test failures, zero clippy warnings, all fixtures and generated inputs match within
the stated tolerance, and every accepted divergence is written down.

## Stage 5: Benchmarks

Start the `bench` bucket. Measure the same workload on both sides, through the real integration path
(including the napi / WASM boundary and JSON or serde cost), not just the inner Rust function:

- `rust_port`: first correct idiomatic port (`--release`).
- `rust_optimized`: after fixing the hot spots found with a profiler (`cargo flamegraph`, `samply`),
  `lto = "fat"`, `codegen-units = 1`, `panic = "abort"` where safe.
- `rust_pgo` (optional): PGO if `llvm-profdata` exists; see the guide.

Log each with `log-benchmark`. Report speedup **and** memory, p99 latency, binary size and build time.
If the end-to-end win is below what Stage 0 promised, say so plainly and recommend keep or revert.

## Stage 6: Integrate, roll out, report

Start the `rollout` bucket. Wire the Rust code behind the existing TS API with a **feature flag** registered
wherever the repo registers flags, keep the TS implementation as
the fallback, and run in **shadow mode** first (call both, compare, log mismatches, return the TS result).
Promote when the mismatch rate is zero over a meaningful window; delete the TS path in a later PR.
Details: `references/repo-integration.md`, section 4.

Finish with the report and a short executive summary:

```bash
node "{skill_dir}/scripts/telemetry.mjs" scan-codebase --telemetry "{workspace}/migration_telemetry.json" --phase after --dir "{rust_src_dir}"
node "{skill_dir}/scripts/telemetry.mjs" report --telemetry "{workspace}/migration_telemetry.json" --out "{output_dir}/migration_report.md"
```

The summary states: what moved, measured before/after, accepted divergences, how it is wired and flagged,
how to roll back, and what is left.

## Repository conventions that apply to the work itself

- Branch from the latest default branch; follow the repo's commit and PR conventions; never skip its hooks.
- Prettier does not format Rust: run `cargo fmt`. A crate inside a JS package is built through that
  package's `package.json` scripts (see the integration reference).
- Update the owning package's docs and, for a new boundary, write the ADR/RFC the repo expects.
- Review the TypeScript glue like any other code before opening the PR.

## Bundled resources

- [references/migration-guide.md](references/migration-guide.md): strategies, blueprint spec, golden-fixture and
  differential harness, benchmarking, PGO, telemetry recipes.
- [references/js-to-rust-mapping.md](references/js-to-rust-mapping.md): types, async, errors, strings and numbers,
  npm → crate map, JS quirks to reproduce.
- [references/repo-integration.md](references/repo-integration.md): where the crate lives, napi-rs build wiring,
  CI and containers, flags, shadow mode, PR hygiene.
- [scripts/telemetry.mjs](scripts/telemetry.mjs): dependency-free (Node >= 18.3) ledger CLI (`init`, `start-bucket`, `end-bucket`,
  `scan-codebase`, `log-benchmark`, `log-test-run`, `log-parity-run`, `log-opportunity`, `report`).
