# JavaScript / TypeScript to Rust: Mapping Reference

Translate **observable behaviour**, not syntax. Sections: 1 types, 2 control flow and errors, 3 async,
4 strings and numbers, 5 quirks to reproduce, 6 npm to crate map, 7 modules and structure, 8 boundary types.

## 1. Types

| TypeScript                              | Rust                                                                          | Notes |
| --------------------------------------- | ----------------------------------------------------------------------------- | ----- |
| `number`                                | `f64` by default; `i64`/`u32`/`usize` only when the value is provably integral and in range | JS `number` is always f64. Integers above 2^53 lose precision in JS, so a Rust `i64` result can legitimately differ. Decide per field and document it |
| `bigint`                                | `i128`, `num-bigint::BigInt`                                                  | Crosses napi as `BigInt` |
| `string`                                | `String` / `&str` / `Cow<str>`                                                | JS strings are UTF-16; see section 4 |
| `boolean`                               | `bool`                                                                        |       |
| `null`, `undefined`                     | `Option<T>`                                                                   | If the API distinguishes the two, model it: `enum Nullable<T> { Undefined, Null, Value(T) }` or `Option<Option<T>>` for patch semantics |
| `T[]`                                   | `Vec<T>` (owned), `&[T]` (borrowed)                                           | Hot numeric arrays: `Vec<f64>`, or struct-of-arrays |
| `[A, B]` tuple                          | `(A, B)`                                                                      |       |
| `{ a: A; b?: B }`                       | `struct { a: A, b: Option<B> }`                                               | `#[serde(default, skip_serializing_if = "Option::is_none")]` for optional fields |
| `Record<string, T>`                     | `HashMap<String, T>`; `BTreeMap` for deterministic order; `IndexMap` to keep insertion order | JS orders integer-like keys ascending first, then string keys by insertion; reproduce if order is observable |
| `Map<K, V>`, `Set<T>`                   | `HashMap`/`IndexMap`, `HashSet`/`IndexSet`                                    | Map/Set keep insertion order: use `indexmap` when iteration order matters |
| `A \| B` (discriminated union)          | `#[serde(tag = "type")] enum`                                                 | The idiomatic win: exhaustive `match` |
| `A \| B` (untagged)                     | `#[serde(untagged)] enum`, or split into explicit variants                    | Untagged is order-sensitive and gives poor errors |
| string literal union `'a' \| 'b'`       | `enum` with `#[serde(rename_all = "...")]`                                    |       |
| `enum` (TS)                             | `enum` + `Display`/`FromStr`/`serde` (`strum` helps)                          | Numeric TS enums also map reverse; check if used |
| `any`, `unknown`                        | `serde_json::Value` at the edge, then parse into a typed struct               | Never carry `Value` through the core |
| `Date`                                  | `chrono::DateTime<Utc>` / `time::OffsetDateTime`; or `i64` ms since epoch     | Crosses napi as a number of ms; pick one representation |
| `Buffer` / `Uint8Array`                 | `Vec<u8>` / `&[u8]` / `bytes::Bytes`                                          | Zero-copy via napi `Buffer` |
| `Function` / callback                   | generic `F: Fn(..)`, `Box<dyn Fn>`, or `ThreadsafeFunction` at the napi edge  | Avoid callbacks into JS on hot paths |
| class with state                        | `struct` + `impl`; expose as `#[napi]` struct                                 | No inheritance: use composition + traits |
| interface / structural typing           | `trait` when behaviour varies; plain `struct` when only data                  | Do not create a trait for one implementation |
| `readonly`, `as const`                  | default immutability; `const`/`static`                                        |       |
| generics `<T extends X>`                | generics with trait bounds `<T: X>`                                           |       |
| `Promise<T>`                            | `async fn -> T` (tokio) or sync fn run on a worker thread                     | See section 3 |
| module-level mutable state              | pass state in (a struct); if truly global, `OnceLock`/`LazyLock` + `Mutex`    | Hidden globals were a bug source in TS: do not port them blindly |

## 2. Control flow and errors

| TypeScript                               | Rust                                                               |
| ---------------------------------------- | ------------------------------------------------------------------ |
| `throw new Error(msg)`                   | `Err(MyError::...)` via `thiserror`; propagate with `?`            |
| `try { } catch (e) { }`                  | `match`/`?`/`map_err`; no catch-all swallow                        |
| `Error` subclasses                       | variants of one `enum` error type per crate                        |
| `x?.y`, `x ?? d`                         | `x.as_ref().map(..)`, `x.unwrap_or(d)` / `unwrap_or_else`          |
| `if (!x)` (truthy check)                 | explicit: `x.is_some()`, `!s.is_empty()`, `n != 0.0 && !n.is_nan()` |
| `for ... of`, `.map/.filter/.reduce`     | iterator chains; `for` when clearer                                |
| `arr.sort((a,b)=>a-b)`                   | `sort_by(\|a,b\| a.total_cmp(b))` (stable); `sort_unstable_by` when order of equals is unobservable |
| `array[i]` out of range gives `undefined` | `arr.get(i)` returns `Option`; indexing panics                    |
| `switch` with fallthrough                | `match`; model fallthrough explicitly                              |
| labelled `break`/`continue`              | labelled loops are supported in Rust                               |
| getters/setters                          | plain methods                                                      |
| `JSON.parse` / `JSON.stringify`          | `serde_json`; define the struct, do not parse into `Value` and poke |

Error crossing the napi boundary: map the Rust error to `napi::Error` with a stable `code` string and the
original message, so TS callers that branch on `e.message` or `e.code` keep working.

## 3. Async, Promises and the event loop

| TypeScript                              | Rust                                                                        |
| --------------------------------------- | --------------------------------------------------------------------------- |
| `async function`/`await`                | `async fn`/`.await` on `tokio` (multi-thread runtime for services)          |
| `Promise.all([...])`                    | `tokio::try_join!` / `futures::future::try_join_all`                        |
| `Promise.allSettled`                    | `futures::future::join_all` collecting `Result`s                            |
| `Promise.race`                          | `tokio::select!` (cancels the losers by dropping them: check side effects)  |
| `setTimeout`, `setInterval`             | `tokio::time::sleep`, `tokio::time::interval`                               |
| `await` in a loop (sequential)          | keep sequential unless the TS was accidentally serial; parallelise with `buffer_unordered(n)` and a bound |
| unbounded `Promise.all(items.map(...))` | bounded concurrency: `stream::iter(..).buffer_unordered(N)`; Rust will not hide the overload |
| `AbortController`                       | `tokio_util::sync::CancellationToken`                                       |
| `EventEmitter`                          | `tokio::sync::broadcast` / `mpsc` channels                                  |
| streams (`Readable`)                    | `futures::Stream`, `tokio::io::AsyncRead`                                   |
| `worker_threads`                        | `std::thread` / `rayon` for CPU work, `tokio::task::spawn_blocking`         |
| unhandled rejection                     | an unawaited `JoinHandle` that errors: always join or log                   |

Rules of thumb:

- **CPU work is not async.** Do not mark a pure function `async`. Use `rayon` or `spawn_blocking`.
- Never block the tokio runtime with sync I/O or heavy compute; use `spawn_blocking`.
- Do not hold a `std::sync::Mutex` guard across `.await`; use `tokio::sync::Mutex` or restructure.
- A napi export doing heavy work runs as an `AsyncTask` (libuv pool) so the Node event loop keeps turning.
- Cancellation in Rust is dropping the future: write code that is safe to drop between awaits.

## 4. Strings and numbers

**Strings**

- JS `length`, `charAt`, `slice`, `substring`, `indexOf` count **UTF-16 code units**. Rust `len()` counts
  UTF-8 bytes; `chars().count()` counts code points; neither is JS's length. If the observable result uses a
  length or index (truncation to 50 chars, offsets into text), reproduce with
  `s.encode_utf16().count()` and convert indexes with care, or document the change for non-BMP input.
- Slicing a `&str` at a non-boundary panics. Slice via `char_indices` or `get(a..b)`.
- `toLowerCase`/`toUpperCase`: Unicode-aware both sides; locale variants (`toLocaleLowerCase('tr')`) are not.
- `normalize('NFC')` → `unicode-normalization` crate. `localeCompare`/`Intl.Collator` → `icu` crate; plain
  `cmp` is **not** the same ordering.
- `trim()` differs in what it counts as whitespace; JS also trims U+FEFF. Verify with fixtures.
- Lone surrogates exist in JS strings and cannot be a Rust `String`. Rare; if input is untrusted, test it.

**Numbers**

- All JS numbers are f64. `a + b` with integers above 2^53 is lossy; `i64` is not. Decide and test.
- Bitwise operators coerce to **int32**: `x | 0`, `>>>` are int32/uint32 wraparound. Port as
  `(x as i64 as i32)` style with explicit `wrapping_*`, not `as` on a possibly NaN/huge f64 without thinking.
  (Rust `f64 as i32` saturates and maps NaN to 0, JS wraps modulo 2^32.)
- `%` on negatives: JS and Rust `%` both keep the dividend's sign, but `rem_euclid` is what many programs mean.
- Division by zero: JS gives `Infinity`/`NaN`; Rust integer division panics. Floats behave like JS.
- `Math.round(x)` rounds half toward **+Infinity** (`-2.5` → `-2`). Rust `f64::round` rounds half away
  from zero (`-2.5` → `-3`). Port: `(x + 0.5).floor()` (mind the 0.49999999999999994 edge) or an explicit rule.
- `toFixed(n)` works on the exact binary value and, on an exact tie, picks the larger number
  (`(2.5).toFixed(0)` is `"3"`, `(0.125).toFixed(2)` is `"0.13"`); Rust `format!("{:.0}", 2.5)` rounds the tie
  half-to-even (`"2"`). Non-tie values such as `1.005` agree. Reproduce ties explicitly if the text is observable.
- `Number.prototype.toString()` shortest round-trip form (`1e21`, `0.1`); Rust `{}` for f64 differs for
  large/small exponents. Use the `ryu`/`ryu-js` crate to match JS formatting when output text is observable.
- `parseInt(s)` stops at the first non-digit and accepts leading whitespace and `+`/`-`; `parseFloat` likewise;
  `Number(s)` is strict-ish (`''` → 0, `'0x10'` → 16). Rust `parse` is strict: write a helper that mirrors the
  JS function used, and fixture it.
- `-0`: JS keeps it, prints `0` through `String()`, `Object.is(-0, 0)` is false; JSON drops the sign.
- `NaN !== NaN`; Rust `f64::NAN != f64::NAN` too, but `sort` needs `total_cmp`; `HashMap` keys cannot be f64.

**Dates**

- `new Date(string)` parsing is implementation-defined outside ISO 8601 and depends on the local time zone;
  `Date#getHours()` etc. use local time. Prefer UTC in the port; test with `TZ` set both ways.
- Month indexes in JS are 0-based; Rust crates are 1-based.

## 5. Quirks to hunt and reproduce (or consciously fix)

Grep the original for these; each is a likely parity break.

| Quirk in JS                                              | What to do in Rust                                                    |
| -------------------------------------------------------- | --------------------------------------------------------------------- |
| `==` and `+` coercion (`'1' + 1`, `null == undefined`)   | Make the intended types explicit; fixture the surprising cases        |
| truthiness (`0`, `''`, `NaN`, `null`, `undefined` falsy) | Spell out every case                                                  |
| `Array.prototype.sort()` with no comparator is lexicographic (`[10, 9, 1]` → `[1, 10, 9]`) | Reproduce if the output relied on it                |
| sort stability, `localeCompare` ordering                 | `sort_by` is stable; collation needs `icu`                            |
| `parseInt` without radix; `parseInt('08')`               | Mirror the exact JS function                                          |
| object key order (integer-like keys first)               | `IndexMap` plus an explicit key-ordering helper                       |
| `JSON.stringify`: drops `undefined`/functions, `NaN`→`null`, `Date`→ISO string, `toJSON` hooks | Mirror with `serde` attributes and custom serialisers |
| `JSON.parse` big numbers lose precision; duplicate keys: last wins | `serde_json` `arbitrary_precision` is a different behaviour: avoid unless intended |
| regex features: lookbehind, backreferences, named groups, `u`/`y`/`s` flags, case-folding | `regex` crate has **no lookaround or backreferences**; use `fancy-regex` or rewrite the logic; fixture every pattern |
| regex `lastIndex` state with `g` flag                    | stateless in Rust; port the loop logic, not the flag                  |
| `Intl.NumberFormat`, `toLocaleString`                    | ICU4X (`icu`), or avoid by formatting in TS around the Rust core      |
| `String#split` with limit / regex captures               | Different semantics: fixture                                          |
| `Array(n)` holes, `delete arr[i]`, sparse arrays         | `Vec<Option<T>>`; ask whether holes are real                          |
| closures capturing loop variables, `var` hoisting        | usually already `let`; check                                          |
| mutation of arguments / shared references                | Rust forces a decision: clone or `&mut`; check callers relied on aliasing |
| reliance on insertion order of `Set`/`Map`               | `indexmap`                                                            |
| `Date.now()`, `Math.random()`, `performance.now()` inside logic | Inject a clock and an RNG; seed it in tests                    |
| prototype pollution / `Object.assign` merge semantics    | Explicit merge function; usually a bug to fix, log it                 |
| swallowed promise rejection / missing `await`            | Latent bug: log it, decide the Rust behaviour                         |

## 6. npm to crate map

Pick the crate by behaviour, not name. Check maintenance and licence, trim features.

| npm                              | Rust crate(s)                                    | Caveat |
| -------------------------------- | ------------------------------------------------ | ------ |
| `lodash` (pure helpers)          | std iterators, `itertools`                       | Most helpers vanish |
| `date-fns`, `dayjs`, `moment`    | `chrono`, `time`, `jiff`                         | Time zones: `chrono-tz`/`jiff` |
| `zod`, `yup`, `ajv`              | `serde` + `validator` / `garde`, `jsonschema`    | Parse, don't validate |
| `uuid`                           | `uuid`                                           |        |
| `crypto` (node)                  | `sha2`, `hmac`, `rand`, `aes-gcm`, `ring`        | Same bytes in/out; fixture hashes |
| `jsonwebtoken`                   | `jsonwebtoken`                                   | Algorithm and claim validation parity |
| `bcrypt`/`argon2`                | `argon2`, `bcrypt`                               |        |
| `axios`, `node-fetch`            | `reqwest`                                        | Route calls through the project's single client module per upstream |
| `express`, `fastify`             | `axum`, `actix-web`                              | A new service is a bigger decision than a library |
| `ws`, `socket.io`                | `tokio-tungstenite`, `axum` ws                   | socket.io protocol is not trivial; keep it in socket-service |
| `mongodb`                        | `mongodb` (official async driver)                | Keep the existing repository/store layer |
| `pg`                             | `sqlx`, `tokio-postgres`                         | Pass the pool in; the core never opens connections |
| `ioredis`, `redis`               | `redis` (`tokio-comp`), `deadpool-redis`         |        |
| `@google-cloud/pubsub`           | `google-cloud-pubsub`                            | Prefer keeping Pub/Sub in the host service |
| `pino`, `winston`                | `tracing` + `tracing-subscriber`                 | Match log field names the pipeline expects |
| `prom-client`, OTel              | `opentelemetry`, `metrics`                       | Keep label cardinality low |
| `p-limit`, `p-queue`             | `tokio::sync::Semaphore`, `buffer_unordered`     |        |
| `csv-parse`, `papaparse`         | `csv`                                            | Quoting and BOM behaviour differ: fixture |
| `xlsx`                           | `calamine` (read), `rust_xlsxwriter` (write)     |        |
| `pdf-parse`, `pdfjs`             | `lopdf`, `pdf-extract`                           | Text extraction quality differs a lot |
| `sharp`                          | `image`, `fast_image_resize`                     | Already native: usually **do not port** |
| `cheerio`, `jsdom`               | `scraper`, `html5ever`                           |        |
| `marked`, `remark`               | `pulldown-cmark`, `comrak`                       |        |
| `yaml`, `js-yaml`                | `serde_yaml` (or `serde_yml`)                    |        |
| `commander`, `yargs`             | `clap`                                           |        |
| `dotenv`                         | `dotenvy` (binaries only)                        | Services read config in the host |
| `fast-xml-parser`                | `quick-xml`                                      |        |
| `geolib`, hand-rolled haversine  | one shared implementation                        | Port the single owner of the capability, never a per-package copy |
| `fuse.js`, fuzzy                 | `nucleo`, `strsim`, `fuzzy-matcher`              | Scores differ: fixture ordering |
| `bignumber.js`, `decimal.js`     | `rust_decimal`, `bigdecimal`                     | Money: never `f64` |

If a package is itself a thin wrapper over native code (sharp, bcrypt, better-sqlite3), the port gains
nothing. Say so and leave it.

## 7. Modules and structure

- One TS file or class rarely maps to one Rust file. Split by responsibility; keep files <= 400 LOC.
- Barrel `index.ts` → `mod.rs`/`lib.rs` re-exports (`pub use`) kept deliberately small.
- Circular imports in TS must be broken for Rust (modules cannot cyclically depend across crates; within a
  crate it compiles but signals a design smell). Extract the shared type.
- `export default` and wide `export *` disappear: be explicit about `pub`.
- Naming: `camelCase` → `snake_case` functions, `PascalCase` types, `SCREAMING_SNAKE` consts. At the
  napi/serde boundary keep the **JS-facing names** (`#[napi(js_name = "scoreLoad")]`,
  `#[serde(rename_all = "camelCase")]`) so TS call sites do not change.
- Tests: `*.test.ts` cases become `#[cfg(test)]` modules or `tests/*.rs`; golden fixtures live in `tests/fixtures/`.

## 8. Boundary types (napi-rs / WASM)

- Primitives, `String`, `Vec<T>` of primitives, `Buffer`: cheap.
- `#[napi(object)]` structs: converted field by field each call; fine for small records, costly for deep graphs.
- `serde_json::Value` / large nested arrays: serialise once, do the work in Rust, serialise once back.
  Better: pass bytes (`Buffer` of JSON or a binary format) when the payload is large.
- Return **one** result for a batch, not N callbacks.
- `u64`/`i64` crosses as `BigInt` (or loses precision as `number` depending on the binding): choose
  deliberately; many IDs and timestamps want `f64`/`BigInt` handling documented.
- Errors: `napi::Error` with a status and message; never let a panic escape.
