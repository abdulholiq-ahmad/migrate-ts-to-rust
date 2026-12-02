#!/usr/bin/env python3
"""Migration ledger for TypeScript/JavaScript -> Rust ports (stdlib only).

Records measured facts in one JSON file so the final report never relies on memory:
timed buckets, code census before/after, benchmarks, test iterations, parity iterations and
logged opportunities (latent bugs, quirks). `report` renders them as Markdown.

Usage: telemetry.py <command> --telemetry FILE [options]   (see --help of each command)
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from datetime import datetime, timezone
from pathlib import Path

BUCKETS = ["discovery", "blueprint", "rewrite", "test_heal", "parity", "bench", "rollout"]
STAGES = ["ts_baseline", "rust_port", "rust_optimized", "rust_pgo"]
CATEGORIES = ["latent_bug", "quirk", "performance", "safety", "hygiene", "architecture"]
SKIP_DIRS = {"node_modules", ".git", "dist", "lib", "build", "coverage", "target", ".next", "out", "__snapshots__"}
TS_EXT = {".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"}
TEST_RE = re.compile(r"(\.test\.|\.spec\.|__tests__|__mocks__|/e2e/|/fixtures/)")


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def load(path: str) -> dict:
    p = Path(path)
    if not p.exists():
        sys.exit(f"error: {path} not found; run `init` first")
    return json.loads(p.read_text())


def save(path: str, data: dict) -> None:
    Path(path).write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n")


def close_open_buckets(data: dict) -> None:
    for name, b in data["buckets"].items():
        if b.get("started_at"):
            start = datetime.fromisoformat(b["started_at"])
            b["seconds"] = round(b.get("seconds", 0) + (datetime.now(timezone.utc) - start).total_seconds(), 1)
            b["started_at"] = None


# ----------------------------------------------------------------------------- census

def strip_comments(text: str, lang: str) -> tuple[int, int]:
    """Return (code_lines, comment_lines) with a small state machine for // and /* */ comments."""
    code = comment = 0
    in_block = False
    for raw in text.splitlines():
        line = raw.strip()
        if not line:
            continue
        if in_block:
            comment += 1
            if "*/" in line:
                in_block = False
            continue
        if line.startswith("//"):
            comment += 1
        elif line.startswith("/*"):
            comment += 1
            if "*/" not in line:
                in_block = True
        else:
            code += 1
    return code, comment


def max_nesting(text: str) -> int:
    depth = peak = 0
    for ch in text:
        if ch == "{":
            depth += 1
            peak = max(peak, depth)
        elif ch == "}":
            depth = max(0, depth - 1)
    return peak


def scan(directory: str, include_tests: bool) -> dict:
    root = Path(directory)
    if not root.exists():
        sys.exit(f"error: {directory} does not exist")
    stats = {
        "files": 0, "code_loc": 0, "comment_loc": 0, "max_file_loc": 0, "files_over_400": 0, "max_nesting": 0,
        "any_count": 0, "ts_suppressions": 0, "async_fns": 0, "await_count": 0, "throw_count": 0, "npm_imports": 0,
        "unsafe_blocks": 0, "unwrap_expect": 0, "todo_markers": 0, "test_files_skipped": 0, "languages": {},
    }
    npm = set()
    for path in root.rglob("*"):
        if not path.is_file() or any(part in SKIP_DIRS for part in path.parts):
            continue
        ext = path.suffix
        is_rust = ext == ".rs"
        if ext not in TS_EXT and not is_rust:
            continue
        if not include_tests and not is_rust and TEST_RE.search(str(path)):
            stats["test_files_skipped"] += 1
            continue
        try:
            text = path.read_text(errors="replace")
        except OSError:
            continue
        code, comment = strip_comments(text, "rust" if is_rust else "ts")
        stats["files"] += 1
        stats["code_loc"] += code
        stats["comment_loc"] += comment
        stats["max_file_loc"] = max(stats["max_file_loc"], code)
        stats["files_over_400"] += 1 if code > 400 else 0
        stats["max_nesting"] = max(stats["max_nesting"], max_nesting(text))
        stats["todo_markers"] += len(re.findall(r"\b(TODO|FIXME|HACK|XXX)\b", text))
        stats["languages"][ext] = stats["languages"].get(ext, 0) + 1
        if is_rust:
            stats["unsafe_blocks"] += len(re.findall(r"\bunsafe\b", text))
            stats["unwrap_expect"] += len(re.findall(r"\.(unwrap|expect)\(", text))
        else:
            stats["any_count"] += len(re.findall(r":\s*any\b|\bas any\b|<any>|any\[\]", text))
            stats["ts_suppressions"] += len(re.findall(r"@ts-ignore|@ts-expect-error|@ts-nocheck", text))
            stats["async_fns"] += len(re.findall(r"\basync\b", text))
            stats["await_count"] += len(re.findall(r"\bawait\b", text))
            stats["throw_count"] += len(re.findall(r"\bthrow\b", text))
            for m in re.finditer(r"""(?:from\s+|require\()\s*['"]([^'".][^'"]*)['"]""", text):
                spec = m.group(1)
                if not spec.startswith("node:"):
                    npm.add("/".join(spec.split("/")[:2]) if spec.startswith("@") else spec.split("/")[0])
    stats["npm_imports"] = len(npm)
    stats["npm_packages"] = sorted(npm)
    total = stats["code_loc"] + stats["comment_loc"]
    stats["comment_pct"] = round(100 * stats["comment_loc"] / total, 1) if total else 0.0
    return stats


# ----------------------------------------------------------------------------- commands

def cmd_init(a):
    if Path(a.telemetry).exists() and not a.force:
        sys.exit(f"error: {a.telemetry} exists (use --force to overwrite)")
    data = {
        "project": a.project_name, "source_lang": a.source_lang, "created_at": now(),
        "buckets": {b: {"seconds": 0.0, "started_at": None} for b in BUCKETS},
        "census": {}, "benchmarks": {}, "test_runs": [], "parity_runs": [], "opportunities": [],
    }
    save(a.telemetry, data)
    print(f"initialised {a.telemetry}")


def cmd_start(a):
    data = load(a.telemetry)
    close_open_buckets(data)
    data["buckets"][a.bucket]["started_at"] = datetime.now(timezone.utc).isoformat()
    save(a.telemetry, data)
    print(f"bucket {a.bucket} started")


def cmd_end(a):
    data = load(a.telemetry)
    close_open_buckets(data)
    save(a.telemetry, data)
    print("open buckets closed")


def cmd_scan(a):
    data = load(a.telemetry)
    stats = scan(a.dir, a.include_tests)
    stats["dir"] = a.dir
    stats["scanned_at"] = now()
    if a.coverage_pct is not None:
        stats["coverage_pct"] = a.coverage_pct
    if a.clippy_warnings is not None:
        stats["clippy_warnings"] = a.clippy_warnings
    data["census"][a.phase] = stats
    save(a.telemetry, data)
    print(json.dumps({k: v for k, v in stats.items() if k != "npm_packages"}, indent=2))


def cmd_bench(a):
    data = load(a.telemetry)
    entry = {k: v for k, v in {
        "label": a.label, "wall_time_ms": a.wall_time_ms, "peak_rss_mb": a.peak_rss_mb, "ops_per_sec": a.ops_per_sec,
        "p50_ms": a.p50_ms, "p99_ms": a.p99_ms, "binary_size_mb": a.binary_size_mb, "notes": a.notes, "at": now(),
    }.items() if v is not None}
    data["benchmarks"][a.stage] = entry
    save(a.telemetry, data)
    print(f"logged benchmark {a.stage}")


def cmd_test(a):
    data = load(a.telemetry)
    if a.iteration > 5:
        print("warning: more than 5 self-healing iterations; document the remaining gap instead of looping", file=sys.stderr)
    data["test_runs"].append({
        "iteration": a.iteration, "total": a.total, "passed": a.passed, "failed": a.failed,
        "coverage_pct": a.coverage_pct, "clippy_warnings": a.clippy_warnings,
        "failures_summary": a.failures_summary, "fix_applied": a.fix_applied, "at": now(),
    })
    save(a.telemetry, data)
    print(f"logged test run {a.iteration}")


def cmd_parity(a):
    data = load(a.telemetry)
    if a.iteration > 5:
        print("warning: more than 5 parity iterations; document the remaining gap instead of looping", file=sys.stderr)
    data["parity_runs"].append({
        "iteration": a.iteration, "cases_tested": a.cases_tested, "cases_passed": a.cases_passed,
        "max_abs_error": a.max_abs_error, "divergence_cause": a.divergence_cause, "fix_applied": a.fix_applied, "at": now(),
    })
    save(a.telemetry, data)
    print(f"logged parity run {a.iteration}")


def cmd_opportunity(a):
    data = load(a.telemetry)
    data["opportunities"].append({
        "category": a.category, "title": a.title, "file": a.file, "description": a.description, "decision": a.decision, "at": now(),
    })
    save(a.telemetry, data)
    print(f"logged {a.category}: {a.title}")


def fmt(v, suffix="") -> str:
    return "-" if v is None else f"{v}{suffix}"


def cmd_report(a):
    data = load(a.telemetry)
    close_open_buckets(data)
    save(a.telemetry, data)
    out = [f"# Migration report: {data['project']} ({data['source_lang'].upper()} to Rust)", "", f"Generated {now()}", ""]

    b = data["benchmarks"]
    base = b.get("ts_baseline")
    out += ["## Benchmarks", "", "| Stage | Wall (ms) | Speedup | Peak RSS (MB) | Ops/s | p99 (ms) | Notes |", "|---|---|---|---|---|---|---|"]
    for s in STAGES:
        e = b.get(s)
        if not e:
            continue
        speed = "-"
        if base and e.get("wall_time_ms") and base.get("wall_time_ms"):
            speed = f"{base['wall_time_ms'] / e['wall_time_ms']:.2f}x"
        out.append(f"| {e.get('label', s)} | {fmt(e.get('wall_time_ms'))} | {speed} | {fmt(e.get('peak_rss_mb'))} | {fmt(e.get('ops_per_sec'))} | {fmt(e.get('p99_ms'))} | {e.get('notes', '')} |")
    if not b:
        out.append("| (none measured) | | | | | | |")
    out.append("")

    before, after = data["census"].get("before"), data["census"].get("after")
    out += ["## Code census", "", "| Metric | Before (TS/JS) | After (Rust) |", "|---|---|---|"]
    for key, label in [("files", "Files"), ("code_loc", "Code LOC"), ("comment_pct", "Comment %"), ("max_file_loc", "Max file LOC"),
                       ("files_over_400", "Files over 400 LOC"), ("max_nesting", "Max brace nesting"), ("any_count", "`any` uses"),
                       ("ts_suppressions", "ts-ignore / expect-error"), ("async_fns", "async keywords"), ("npm_imports", "npm packages"),
                       ("unsafe_blocks", "`unsafe` uses"), ("unwrap_expect", "unwrap / expect"), ("coverage_pct", "Coverage %"), ("clippy_warnings", "Clippy warnings")]:
        out.append(f"| {label} | {fmt((before or {}).get(key))} | {fmt((after or {}).get(key))} |")
    out.append("")

    out += ["## Test iterations", "", "| # | Total | Passed | Failed | Coverage % | Clippy | Summary | Fix |", "|---|---|---|---|---|---|---|---|"]
    for t in data["test_runs"]:
        out.append(f"| {t['iteration']} | {t['total']} | {t['passed']} | {t['failed']} | {fmt(t.get('coverage_pct'))} | {fmt(t.get('clippy_warnings'))} | {t.get('failures_summary') or ''} | {t.get('fix_applied') or ''} |")
    if not data["test_runs"]:
        out.append("| (none) | | | | | | | |")
    out.append("")

    out += ["## Parity iterations", "", "| # | Cases | Passed | Max error | Cause | Fix |", "|---|---|---|---|---|---|"]
    for p in data["parity_runs"]:
        out.append(f"| {p['iteration']} | {p['cases_tested']} | {p['cases_passed']} | {fmt(p.get('max_abs_error'))} | {p.get('divergence_cause') or ''} | {p.get('fix_applied') or ''} |")
    if not data["parity_runs"]:
        out.append("| (none) | | | | | |")
    out.append("")

    out += ["## Latent bugs, quirks and opportunities", ""]
    for cat in CATEGORIES:
        items = [o for o in data["opportunities"] if o["category"] == cat]
        if items:
            out.append(f"### {cat}")
            for o in items:
                where = f" (`{o['file']}`)" if o.get("file") else ""
                decision = f" **Decision:** {o['decision']}" if o.get("decision") else ""
                out.append(f"- **{o['title']}**{where}: {o.get('description') or ''}{decision}")
            out.append("")
    if not data["opportunities"]:
        out += ["(none logged)", ""]

    out += ["## Time per phase", "", "| Phase | Minutes |", "|---|---|"]
    for name in BUCKETS:
        out.append(f"| {name} | {round(data['buckets'][name].get('seconds', 0) / 60, 1)} |")
    out.append("")

    Path(a.out).write_text("\n".join(out))
    print(f"wrote {a.out}")


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def add(name, fn, helptext):
        p = sub.add_parser(name, help=helptext)
        p.add_argument("--telemetry", required=True, help="path to migration_telemetry.json")
        p.set_defaults(fn=fn)
        return p

    p = add("init", cmd_init, "create the ledger")
    p.add_argument("--project-name", required=True)
    p.add_argument("--source-lang", default="ts", choices=["ts", "js"])
    p.add_argument("--force", action="store_true")

    p = add("start-bucket", cmd_start, "start a timed bucket (closes any open one)")
    p.add_argument("--bucket", required=True, choices=BUCKETS)

    add("end-bucket", cmd_end, "close the open bucket")

    p = add("scan-codebase", cmd_scan, "census of a source directory")
    p.add_argument("--phase", required=True, choices=["before", "after"])
    p.add_argument("--dir", required=True)
    p.add_argument("--include-tests", action="store_true")
    p.add_argument("--coverage-pct", type=float)
    p.add_argument("--clippy-warnings", type=int)

    p = add("log-benchmark", cmd_bench, "record a benchmark stage")
    p.add_argument("--stage", required=True, choices=STAGES)
    p.add_argument("--label")
    p.add_argument("--wall-time-ms", type=float)
    p.add_argument("--peak-rss-mb", type=float)
    p.add_argument("--ops-per-sec", type=float)
    p.add_argument("--p50-ms", type=float)
    p.add_argument("--p99-ms", type=float)
    p.add_argument("--binary-size-mb", type=float)
    p.add_argument("--notes")

    p = add("log-test-run", cmd_test, "record one test/clippy iteration")
    p.add_argument("--iteration", type=int, required=True)
    p.add_argument("--total", type=int, required=True)
    p.add_argument("--passed", type=int, required=True)
    p.add_argument("--failed", type=int, required=True)
    p.add_argument("--coverage-pct", type=float)
    p.add_argument("--clippy-warnings", type=int)
    p.add_argument("--failures-summary")
    p.add_argument("--fix-applied")

    p = add("log-parity-run", cmd_parity, "record one differential parity iteration")
    p.add_argument("--iteration", type=int, required=True)
    p.add_argument("--cases-tested", type=int, required=True)
    p.add_argument("--cases-passed", type=int, required=True)
    p.add_argument("--max-abs-error")
    p.add_argument("--divergence-cause")
    p.add_argument("--fix-applied")

    p = add("log-opportunity", cmd_opportunity, "record a latent bug, quirk or opportunity")
    p.add_argument("--category", required=True, choices=CATEGORIES)
    p.add_argument("--title", required=True)
    p.add_argument("--file")
    p.add_argument("--description")
    p.add_argument("--decision", help="reproduce | fix-and-document | ask")

    p = add("report", cmd_report, "render the Markdown report")
    p.add_argument("--out", required=True)

    args = ap.parse_args()
    args.fn(args)


if __name__ == "__main__":
    main()
