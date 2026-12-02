# migrate-ts-to-rust

An agent skill that migrates **JavaScript / TypeScript (Node.js)** code to **Rust** with proven behavioural
parity, measured benchmarks and a safe rollout. Works with Claude Code and any agent that loads
`SKILL.md`-style skills.

JavaScript is already memory-safe and garbage-collected, so Rust is not a safety upgrade here. It pays off for
CPU-bound hot paths, memory-heavy work, GC-sensitive latency tails, true parallelism and single-binary
distribution. This skill is built around that fact: it starts with a **GO / NO-GO gate** and recommends *not*
migrating when the code is I/O-bound or nobody has measured a problem.

## What it does

| Stage | What happens |
| ----- | ------------ |
| 0. Scope | Profile the original, pick an integration strategy (napi-rs, WASM, standalone binary, service), decide GO / NO-GO |
| 1. Audit | 6-section blueprint; every JS quirk and latent bug logged with a decision (reproduce / fix / ask) |
| 2. Scaffold | `core` crate (`#![forbid(unsafe_code)]`) + thin bindings crate; **golden fixtures captured from the TS original first** |
| 3. Port | Bottom-up, one module at a time, each with a parity test; explicit decisions where Rust cannot match JS |
| 4. Verify | `cargo test`, `clippy -D warnings`, `proptest`, differential run of TS vs Rust through the real binding (max 5 self-healing loops) |
| 5. Benchmark | `ts_baseline` → `rust_port` → `rust_optimized` → optional PGO; speed, memory, p99, binary size |
| 6. Roll out | Feature flag, optional addon load with TS fallback, shadow-mode comparison, promote, retire |

Every number in the final Markdown report comes from a recorded measurement (`scripts/telemetry.mjs`).

## Install

Copy the skill folder where your agent looks for skills.

```bash
# Claude Code, for all projects
cp -R skills/migrate-to-rust ~/.claude/skills/

# or for one project
mkdir -p .claude/skills && cp -R skills/migrate-to-rust .claude/skills/
```

## Use

```
/migrate-to-rust packages/pricing/src
```

or just ask: "port `src/score.ts` to Rust using napi-rs and prove it behaves the same".
Requires Node >= 18.3 (the telemetry script has no dependencies) and, for the Rust stages, a Rust toolchain
(`cargo`, `clippy`, `rustfmt`), plus `@napi-rs/cli` if you choose the napi-rs route.

## Contents

```
skills/migrate-to-rust/
  SKILL.md                         # the workflow the agent follows
  references/
    migration-guide.md             # strategies, blueprint spec, parity harness, benchmarks, PGO, telemetry recipes
    js-to-rust-mapping.md          # types, async, errors, strings/numbers, JS quirks, npm → crate map
    repo-integration.md            # crate placement, build/CI/containers, flags, shadow mode, PR hygiene
  scripts/telemetry.mjs            # ledger + Markdown report (Node, no dependencies)
```

## The JavaScript pitfalls it makes you confront

`Math.round(-2.5)`, UTF-16 string length vs UTF-8, `toFixed` ties, int32 wraparound in bitwise ops,
default lexicographic `Array.sort`, object key order, `JSON.stringify` dropping `undefined`, regex lookbehind
and backreferences (not in the `regex` crate), `Date` parsing and time zones, unbounded `Promise.all`,
panics crossing the napi boundary.

## Acknowledgements

The idea of a "migrate to Rust" skill with telemetry and a staged workflow comes from
[google/skills `migrate-to-rust`](https://github.com/google/skills/tree/main/skills/developers/migrate-to-rust),
which targets C++, Fortran, Java, Python, C and shell. This is an independent implementation written for the
very different JS/TS → Rust problem; it shares no text or code with that project.

## License

MIT. See [LICENSE](LICENSE).
