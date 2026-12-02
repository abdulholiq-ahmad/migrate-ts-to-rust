# Migration Guide: Strategies, Blueprint, Parity Harness, Benchmarks, Telemetry

Companion to [SKILL.md](../SKILL.md). `{skill_dir}` is the directory holding `SKILL.md`;
`{workspace}` is where `migration_telemetry.json` lives.

## Table of contents

1. When Rust is worth it (and when it is not)
2. Integration strategies
3. The 6-section blueprint
4. Golden fixtures
5. Differential parity harness
6. Rust quality bar
7. Benchmarking and optimization
8. PGO (optional)
9. Telemetry recipes

---

## 1. When Rust is worth it (and when it is not)

Worth it:

- CPU-bound work that shows up flat-topped in a profile: parsing, geometry, hashing, compression,
  matching, scoring, large aggregations, text normalisation over millions of rows.
- Memory-heavy work where V8's heap, GC pauses or object overhead dominate (large arrays of small objects
  become `Vec` of structs or struct-of-arrays).
- Latency tails (p99) hurt by GC.
- A need for true parallelism over shared data (`rayon`) without `worker_threads` serialisation.
- One static binary (CLI, sidecar) or code that must run identically in server and browser (WASM).

Not worth it:

- I/O-bound code (waits on Mongo, Postgres, Redis, HTTP). Fix queries, indexes, projections, batching.
- Glue, controllers, validation, orchestration. TypeScript is the right tool.
- Code that changes weekly. Porting freezes behaviour; churn doubles the cost.
- Chatty boundaries: if the hot path calls back into JS thousands of times per request, the napi/WASM
  crossing costs more than it saves.
- "It is safer": JS is memory-safe already. Rust's type system helps, but that alone does not justify a port.

Cheaper first moves to rule out: a better algorithm, memoisation, a `Map` instead of `Array.find`,
streaming instead of buffering, `worker_threads`, a native npm dependency that already does it.

## 2. Integration strategies

| Strategy                  | Crates                                  | Boundary cost                          | Use when                                           | Watch out for                                                    |
| ------------------------- | --------------------------------------- | -------------------------------------- | -------------------------------------------------- | ---------------------------------------------------------------- |
| **napi-rs addon**         | `napi`, `napi-derive`                   | Low for typed args and `Buffer`; JSON-heavy args cost serde | Node service or lib calls a CPU-bound function | Prebuilt binaries per platform/arch (linux-x64-gnu, arm64, darwin); Cloud Run image must contain the right `.node`; `unsafe` lives in macro output |
| **WASM**                  | `wasm-bindgen`, `serde-wasm-bindgen`    | Medium: copies across linear memory    | Same code in browser, extension, edge and server   | No threads by default; no filesystem/network; bundle size        |
| **Standalone binary**     | `clap`, `tokio`                         | Process spawn + stdin/stdout or files  | CLI, batch, ETL, scheduled job                     | Packaging into the image; observability and exit codes           |
| **Rust service**          | `axum`, `tokio`, `tracing`              | Network call                           | Own scaling, own team, own SLO                     | **Needs a written justification**, new deploy path, new on-call surface      |
| **Full rewrite**          | -                                       | -                                      | Almost never                                       | Only with a written plan and a parity corpus                     |

Defaults: start with **napi-rs** for a Node-hosted hot path and **standalone binary** for batch work. Keep
the boundary **coarse**: pass a batch in, get a batch out. Pass `Buffer`/`Uint8Array`, numbers, strings and
flat typed structures; avoid passing large nested object graphs, which are serialised both ways.

Async: a napi-rs function that does heavy work must run on the libuv thread pool (`AsyncTask`) or return a
`Promise` via `tokio`; a synchronous export blocks the Node event loop exactly like slow JS would.

## 3. The 6-section blueprint

Save as `MIGRATION_BLUEPRINT.md` beside the code.

1. **Scope, evidence and census.** What moves and what stays. Profile summary and baseline numbers. Output
   of `scan-codebase --phase before` (files, LOC, `any` count, async functions, max nesting). The GO/NO-GO
   paragraph from Stage 0.
2. **Behavioural contract and quirks.** Every observable behaviour the port must keep: inputs, outputs,
   errors, ordering, rounding, locale, time zone, number ranges. List each quirk with `file:line` and a
   decision: **reproduce**, **fix and document**, or **ask**. Latent bugs found go here too.
3. **Target architecture and mapping table.**

   | TS file and symbol         | Rust module and item          | Transformation                   | LOC target |
   | -------------------------- | ----------------------------- | -------------------------------- | ---------- |
   | `src/score.ts::scoreLoad`  | `src/score/mod.rs::score_load`| `number` to `f64`, union to enum | <= 400     |

   Plus the crate layout (core, bindings, optional CLI) and the dependency map (npm → crate).
4. **API and call-site modernisation.** Concrete before/after from real call sites: the TS signature that
   stays, the Rust signature underneath, how errors and `undefined` cross the boundary.
5. **Verification plan.** Golden fixtures, differential harness, `proptest` properties, tolerance for floats,
   coverage target, and the list of accepted divergences (initially empty).
6. **Benchmark, rollout and rollback.** Metrics and workload, success threshold, flag name, shadow-mode
   plan, rollback trigger, phased milestones, open questions.

## 4. Golden fixtures

The TS original is the oracle. Generate fixtures **first**.

```ts
// scripts/capture-fixtures.ts (throwaway tool, lives with the tests, not in src/)
import { writeFileSync } from 'node:fs'
import { scoreLoad } from '../src/score'

const cases = loadCorpus() // edge cases + seeded random + sanitized production samples
const out = cases.map((input) => {
    try { return { input, output: scoreLoad(input) } }
    catch (e) { return { input, error: { name: (e as Error).name, message: (e as Error).message } } }
})
writeFileSync('fixtures/score.jsonl', out.map((r) => JSON.stringify(r)).join('\n'))
```

Rules:

- Deterministic: seed any PRNG, freeze `Date.now()`, fix the time zone (`TZ=UTC`) and locale.
- Corpus includes boundaries: empty, one element, huge, `0`, `-0`, `NaN`, `Infinity`, negative, very large
  integers above 2^53, Unicode (emoji, combining marks, RTL), unusual whitespace, very long strings.
- Capture thrown errors too: a port that stops throwing where the original threw is a divergence.
- **JSON cannot carry everything**: `undefined`, `NaN`, `Infinity`, `-0`, `BigInt`, `Date`, `Map`, `Set`. Use
  a tagged encoding (`{"$t":"NaN"}`, `{"$t":"undefined"}`) in a shared helper used by both sides.
- Strip PII and secrets from any production-shaped sample before committing.

## 5. Differential parity harness

Fixtures catch known cases; a differential run catches the rest.

1. **Replay fixtures** in Rust: one `#[test]` per fixture file, reading JSONL, calling the function, comparing
   with the tagged decoder. Print the first differing field path on failure, not a wall of JSON.
2. **Live differential**: a Node script `require`s the real `.node` addon (or WASM), generates N inputs
   (seeded; 10k+ for pure functions), calls both implementations and compares structurally.

   ```ts
   const ts = require('../src/score'); const rs = require('../native')
   for (const input of generate(seed, N)) {
       const a = settle(() => ts.scoreLoad(input)); const b = settle(() => rs.scoreLoad(input))
       if (!equal(a, b, { floatTol: 1e-9 })) report(input, a, b)   // stop at first diverging case, minimise it
   }
   ```
3. **Float tolerance**: exact equality for integers, strings, booleans, ordering; relative + absolute epsilon
   for floats (`|a-b| <= abs + rel*max(|a|,|b|)`), documented per function. Reordered reductions and FMA change
   the last bits; that is not a bug, but a different algorithm is.
4. **`proptest` properties** in Rust for invariants that hold regardless of the oracle (idempotence,
   round-trip, monotonicity, no panic on any input).
5. **Bisect** a divergence: shrink the input (proptest does this), find the first intermediate value that
   differs, then consult the quirk list in the mapping reference. Decide: reproduce, fix, or accept and document.
6. **Never panic across the boundary.** A Rust panic in a napi call can take the Node process down. Convert
   fallible paths to `Result` and map to JS errors; use `catch_unwind` only at the binding edge as a backstop.

## 6. Rust quality bar

- Core crate: `#![forbid(unsafe_code)]`, `#![warn(missing_docs)]`. Bindings crate: `#![deny(unsafe_code)]`
  with the macro-generated code the only exception, documented.
- `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test --all-targets`, `cargo test --doc`.
- No `unwrap()`/`expect()`/indexing that can panic in library code; `?` plus `thiserror` for typed errors,
  `anyhow` only in binaries.
- Files <= 400 LOC (hard ceiling 600), one responsibility each; rustdoc on every public item with a
  runnable example where it helps.
- Dependencies: few, maintained, `cargo deny` / `cargo audit` clean, features trimmed
  (`default-features = false`), versions pinned in `Cargo.lock` (commit it for binaries and addons).
- Coverage target >= 90% line coverage on the core (`cargo llvm-cov`), with the fixtures counted.

## 7. Benchmarking and optimization

Benchmark the **integrated** path, on the production-shaped workload, with warm-up.

- JS side: `node --expose-gc`, `mitata` or `tinybench`; run enough iterations for the JIT to settle.
- Rust side: `criterion` for the inner function, plus the Node-level bench through the addon.
- Process level: `hyperfine` for binaries and batch jobs; `/usr/bin/time -l` (macOS) or `-v` (Linux) for peak RSS.
- Record: wall time, ops/sec, p50/p99, peak RSS, binary size, build time, boundary overhead (calling a no-op
  export).

Optimization order (stop when the target is met): fix the algorithm and allocations (reuse buffers,
`Vec::with_capacity`, avoid `clone`, borrow with `&str`/`Cow`), switch to struct-of-arrays for hot numeric
loops, add `rayon` for data-parallel work, then release profile (`opt-level = 3`, `lto = "fat"`,
`codegen-units = 1`, `panic = "abort"` only for binaries where unwinding is not needed). Profile with
`cargo flamegraph` or `samply` before each change; keep a change only if the number moves.

Stages logged in telemetry: `ts_baseline` → `rust_port` → `rust_optimized` → `rust_pgo` (optional).

## 8. PGO (optional)

Only for a standalone binary or service with a stable hot path, when `llvm-profdata` is available
(`rustup component add llvm-tools-preview`; binary under `$(rustc --print sysroot)/lib/rustlib/*/bin/`).

```bash
RUSTFLAGS="-Cprofile-generate=./pgo-data" cargo build --release
./target/release/{bin} {representative_workload}        # run 3-5 representative workloads
llvm-profdata merge -o ./pgo-data/merged.profdata ./pgo-data
RUSTFLAGS="-Cprofile-use=./pgo-data/merged.profdata" cargo build --release
```

Re-run the full test and parity suite on the PGO binary before logging it. Skip PGO for napi addons built
per platform: the build matrix cost rarely pays.

## 9. Telemetry recipes

All commands take `--telemetry "{workspace}/migration_telemetry.json"`.

```bash
T="python3 {skill_dir}/scripts/telemetry.py"
$T init --telemetry ... --project-name "load-scorer" --source-lang ts
$T start-bucket --telemetry ... --bucket discovery        # starting a bucket ends the open one
$T scan-codebase --telemetry ... --phase before --dir apps/libs/foo/src
$T log-benchmark --telemetry ... --stage ts_baseline --label "TS baseline" --wall-time-ms 1840 --peak-rss-mb 310 --ops-per-sec 5400
$T log-opportunity --telemetry ... --category quirk --title "Math.round of -2.5" --file src/round.ts:12 --description "JS rounds half toward +Infinity: -2.5 -> -2. Rust f64::round gives -3."
$T log-test-run --telemetry ... --iteration 1 --total 120 --passed 111 --failed 9 --coverage-pct 84.2 --clippy-warnings 4 --failures-summary "..." --fix-applied "..."
$T log-parity-run --telemetry ... --iteration 1 --cases-tested 10000 --cases-passed 9987 --max-abs-error 3e-12 --divergence-cause "..." --fix-applied "..."
$T log-benchmark --telemetry ... --stage rust_optimized --label "Rust optimized" --wall-time-ms 210 --peak-rss-mb 42 --ops-per-sec 47000 --notes "rayon + SoA"
$T scan-codebase --telemetry ... --phase after --dir apps/libs/foo/native/core/src
$T report --telemetry ... --out migration_report.md
```

Valid buckets: `discovery`, `blueprint`, `rewrite`, `test_heal`, `parity`, `bench`, `rollout`.
Valid benchmark stages: `ts_baseline`, `rust_port`, `rust_optimized`, `rust_pgo`.
Valid opportunity categories: `latent_bug`, `quirk`, `performance`, `safety`, `hygiene`, `architecture`.
