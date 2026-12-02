#!/usr/bin/env node
// Migration ledger for TypeScript/JavaScript -> Rust ports. Node >= 18.3, no dependencies.
//
// Records measured facts in one JSON file so the final report never relies on memory:
// timed buckets, code census before/after, benchmarks, test iterations, parity iterations and
// logged opportunities (latent bugs, quirks). `report` renders them as Markdown.
//
// Usage: node telemetry.mjs <command> --telemetry FILE [options]      (`node telemetry.mjs --help`)

import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, relative } from 'node:path'
import { parseArgs } from 'node:util'

const BUCKETS = ['discovery', 'blueprint', 'rewrite', 'test_heal', 'parity', 'bench', 'rollout']
const STAGES = ['ts_baseline', 'rust_port', 'rust_optimized', 'rust_pgo']
const CATEGORIES = ['latent_bug', 'quirk', 'performance', 'safety', 'hygiene', 'architecture']
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'lib', 'build', 'coverage', 'target', '.next', 'out', '__snapshots__'])
const TS_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'])
const TEST_RE = /(\.test\.|\.spec\.|__tests__|__mocks__|\/e2e\/|\/fixtures\/)/

const now = () => new Date().toISOString().replace(/\.\d{3}Z$/, 'Z')
const die = (msg) => {
    console.error(`error: ${msg}`)
    process.exit(1)
}
const count = (text, re) => (text.match(re) || []).length
const round1 = (n) => Math.round(n * 10) / 10

function load(path) {
    if (!existsSync(path)) die(`${path} not found; run \`init\` first`)
    return JSON.parse(readFileSync(path, 'utf8'))
}
const save = (path, data) => writeFileSync(path, JSON.stringify(data, null, 2) + '\n')

function closeOpenBuckets(data) {
    for (const b of Object.values(data.buckets)) {
        if (b.started_at) {
            b.seconds = round1((b.seconds || 0) + (Date.now() - Date.parse(b.started_at)) / 1000)
            b.started_at = null
        }
    }
}

// ----------------------------------------------------------------------------- census

function countLines(text) {
    let code = 0
    let comment = 0
    let inBlock = false
    for (const raw of text.split('\n')) {
        const line = raw.trim()
        if (!line) continue
        if (inBlock) {
            comment++
            if (line.includes('*/')) inBlock = false
        } else if (line.startsWith('//')) {
            comment++
        } else if (line.startsWith('/*')) {
            comment++
            if (!line.includes('*/')) inBlock = true
        } else {
            code++
        }
    }
    return { code, comment }
}

function maxNesting(text) {
    let depth = 0
    let peak = 0
    for (const ch of text) {
        if (ch === '{') peak = Math.max(peak, ++depth)
        else if (ch === '}') depth = Math.max(0, depth - 1)
    }
    return peak
}

function* walk(dir, root) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
            if (!SKIP_DIRS.has(entry.name)) yield* walk(join(dir, entry.name), root)
        } else if (entry.isFile()) {
            yield join(dir, entry.name)
        }
    }
}

function scan(directory, includeTests) {
    if (!existsSync(directory)) die(`${directory} does not exist`)
    const stats = {
        files: 0, code_loc: 0, comment_loc: 0, max_file_loc: 0, files_over_400: 0, max_nesting: 0,
        any_count: 0, ts_suppressions: 0, async_fns: 0, await_count: 0, throw_count: 0, npm_imports: 0,
        unsafe_blocks: 0, unwrap_expect: 0, todo_markers: 0, test_files_skipped: 0, languages: {},
    }
    const npm = new Set()
    for (const path of walk(directory, directory)) {
        const ext = path.slice(path.lastIndexOf('.'))
        const isRust = ext === '.rs'
        if (!TS_EXT.has(ext) && !isRust) continue
        if (!includeTests && !isRust && TEST_RE.test('/' + relative(directory, path))) {
            stats.test_files_skipped++
            continue
        }
        let text
        try {
            text = readFileSync(path, 'utf8')
        } catch {
            continue
        }
        const { code, comment } = countLines(text)
        stats.files++
        stats.code_loc += code
        stats.comment_loc += comment
        stats.max_file_loc = Math.max(stats.max_file_loc, code)
        if (code > 400) stats.files_over_400++
        stats.max_nesting = Math.max(stats.max_nesting, maxNesting(text))
        stats.todo_markers += count(text, /\b(TODO|FIXME|HACK|XXX)\b/g)
        stats.languages[ext] = (stats.languages[ext] || 0) + 1
        if (isRust) {
            stats.unsafe_blocks += count(text, /\bunsafe\b/g)
            stats.unwrap_expect += count(text, /\.(unwrap|expect)\(/g)
        } else {
            stats.any_count += count(text, /:\s*any\b|\bas any\b|<any>|any\[\]/g)
            stats.ts_suppressions += count(text, /@ts-ignore|@ts-expect-error|@ts-nocheck/g)
            stats.async_fns += count(text, /\basync\b/g)
            stats.await_count += count(text, /\bawait\b/g)
            stats.throw_count += count(text, /\bthrow\b/g)
            for (const m of text.matchAll(/(?:from\s+|require\()\s*['"]([^'".][^'"]*)['"]/g)) {
                const spec = m[1]
                if (spec.startsWith('node:')) continue
                const parts = spec.split('/')
                npm.add(spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0])
            }
        }
    }
    stats.npm_imports = npm.size
    stats.npm_packages = [...npm].sort()
    const total = stats.code_loc + stats.comment_loc
    stats.comment_pct = total ? round1((100 * stats.comment_loc) / total) : 0
    return stats
}

// ----------------------------------------------------------------------------- commands

const num = (v) => (v === undefined ? undefined : Number(v))
const int = (v) => (v === undefined ? undefined : Number.parseInt(v, 10))
const need = (v, name) => (v === undefined ? die(`--${name} is required`) : v)
const oneOf = (v, name, allowed) => (allowed.includes(need(v, name)) ? v : die(`--${name} must be one of: ${allowed.join(', ')}`))
const fmt = (v) => (v === undefined || v === null ? '-' : String(v))

const COMMANDS = {
    init: {
        help: 'create the ledger (--project-name, --source-lang ts|js, --force)',
        options: { 'project-name': { type: 'string' }, 'source-lang': { type: 'string', default: 'ts' }, force: { type: 'boolean' } },
        run(o) {
            if (existsSync(o.telemetry) && !o.force) die(`${o.telemetry} exists (use --force to overwrite)`)
            const lang = oneOf(o['source-lang'], 'source-lang', ['ts', 'js'])
            save(o.telemetry, {
                project: need(o['project-name'], 'project-name'), source_lang: lang, created_at: now(),
                buckets: Object.fromEntries(BUCKETS.map((b) => [b, { seconds: 0, started_at: null }])),
                census: {}, benchmarks: {}, test_runs: [], parity_runs: [], opportunities: [],
            })
            console.log(`initialised ${o.telemetry}`)
        },
    },
    'start-bucket': {
        help: `start a timed bucket, closing any open one (--bucket ${BUCKETS.join('|')})`,
        options: { bucket: { type: 'string' } },
        run(o, data) {
            const bucket = oneOf(o.bucket, 'bucket', BUCKETS)
            closeOpenBuckets(data)
            data.buckets[bucket].started_at = new Date().toISOString()
            console.log(`bucket ${bucket} started`)
            return data
        },
    },
    'end-bucket': {
        help: 'close the open bucket',
        options: {},
        run(o, data) {
            closeOpenBuckets(data)
            console.log('open buckets closed')
            return data
        },
    },
    'scan-codebase': {
        help: 'census of a source directory (--phase before|after, --dir, --include-tests, --coverage-pct, --clippy-warnings)',
        options: {
            phase: { type: 'string' }, dir: { type: 'string' }, 'include-tests': { type: 'boolean' },
            'coverage-pct': { type: 'string' }, 'clippy-warnings': { type: 'string' },
        },
        run(o, data) {
            const phase = oneOf(o.phase, 'phase', ['before', 'after'])
            const stats = scan(need(o.dir, 'dir'), Boolean(o['include-tests']))
            Object.assign(stats, { dir: o.dir, scanned_at: now() })
            if (o['coverage-pct'] !== undefined) stats.coverage_pct = num(o['coverage-pct'])
            if (o['clippy-warnings'] !== undefined) stats.clippy_warnings = int(o['clippy-warnings'])
            data.census[phase] = stats
            const { npm_packages, ...shown } = stats
            console.log(JSON.stringify(shown, null, 2))
            return data
        },
    },
    'log-benchmark': {
        help: `record a benchmark stage (--stage ${STAGES.join('|')}, --label, --wall-time-ms, --peak-rss-mb, --ops-per-sec, --p50-ms, --p99-ms, --binary-size-mb, --notes)`,
        options: Object.fromEntries(['stage', 'label', 'wall-time-ms', 'peak-rss-mb', 'ops-per-sec', 'p50-ms', 'p99-ms', 'binary-size-mb', 'notes'].map((k) => [k, { type: 'string' }])),
        run(o, data) {
            const stage = oneOf(o.stage, 'stage', STAGES)
            const entry = {
                label: o.label, wall_time_ms: num(o['wall-time-ms']), peak_rss_mb: num(o['peak-rss-mb']), ops_per_sec: num(o['ops-per-sec']),
                p50_ms: num(o['p50-ms']), p99_ms: num(o['p99-ms']), binary_size_mb: num(o['binary-size-mb']), notes: o.notes, at: now(),
            }
            data.benchmarks[stage] = Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined))
            console.log(`logged benchmark ${stage}`)
            return data
        },
    },
    'log-test-run': {
        help: 'record one test/clippy iteration (--iteration, --total, --passed, --failed, --coverage-pct, --clippy-warnings, --failures-summary, --fix-applied)',
        options: Object.fromEntries(['iteration', 'total', 'passed', 'failed', 'coverage-pct', 'clippy-warnings', 'failures-summary', 'fix-applied'].map((k) => [k, { type: 'string' }])),
        run(o, data) {
            const iteration = int(need(o.iteration, 'iteration'))
            if (iteration > 5) console.error('warning: more than 5 self-healing iterations; document the remaining gap instead of looping')
            data.test_runs.push({
                iteration, total: int(need(o.total, 'total')), passed: int(need(o.passed, 'passed')), failed: int(need(o.failed, 'failed')),
                coverage_pct: num(o['coverage-pct']), clippy_warnings: int(o['clippy-warnings']),
                failures_summary: o['failures-summary'], fix_applied: o['fix-applied'], at: now(),
            })
            console.log(`logged test run ${iteration}`)
            return data
        },
    },
    'log-parity-run': {
        help: 'record one differential parity iteration (--iteration, --cases-tested, --cases-passed, --max-abs-error, --divergence-cause, --fix-applied)',
        options: Object.fromEntries(['iteration', 'cases-tested', 'cases-passed', 'max-abs-error', 'divergence-cause', 'fix-applied'].map((k) => [k, { type: 'string' }])),
        run(o, data) {
            const iteration = int(need(o.iteration, 'iteration'))
            if (iteration > 5) console.error('warning: more than 5 parity iterations; document the remaining gap instead of looping')
            data.parity_runs.push({
                iteration, cases_tested: int(need(o['cases-tested'], 'cases-tested')), cases_passed: int(need(o['cases-passed'], 'cases-passed')),
                max_abs_error: o['max-abs-error'], divergence_cause: o['divergence-cause'], fix_applied: o['fix-applied'], at: now(),
            })
            console.log(`logged parity run ${iteration}`)
            return data
        },
    },
    'log-opportunity': {
        help: `record a latent bug, quirk or opportunity (--category ${CATEGORIES.join('|')}, --title, --file, --description, --decision)`,
        options: Object.fromEntries(['category', 'title', 'file', 'description', 'decision'].map((k) => [k, { type: 'string' }])),
        run(o, data) {
            const category = oneOf(o.category, 'category', CATEGORIES)
            data.opportunities.push({ category, title: need(o.title, 'title'), file: o.file, description: o.description, decision: o.decision, at: now() })
            console.log(`logged ${category}: ${o.title}`)
            return data
        },
    },
    report: {
        help: 'render the Markdown report (--out)',
        options: { out: { type: 'string' } },
        run(o, data) {
            closeOpenBuckets(data)
            writeFileSync(need(o.out, 'out'), renderReport(data))
            console.log(`wrote ${o.out}`)
            return data
        },
    },
}

function renderReport(data) {
    const out = [`# Migration report: ${data.project} (${data.source_lang.toUpperCase()} to Rust)`, '', `Generated ${now()}`, '']
    const b = data.benchmarks
    const base = b.ts_baseline
    out.push('## Benchmarks', '', '| Stage | Wall (ms) | Speedup | Peak RSS (MB) | Ops/s | p99 (ms) | Notes |', '|---|---|---|---|---|---|---|')
    for (const s of STAGES) {
        const e = b[s]
        if (!e) continue
        const speed = base?.wall_time_ms && e.wall_time_ms ? `${(base.wall_time_ms / e.wall_time_ms).toFixed(2)}x` : '-'
        out.push(`| ${e.label || s} | ${fmt(e.wall_time_ms)} | ${speed} | ${fmt(e.peak_rss_mb)} | ${fmt(e.ops_per_sec)} | ${fmt(e.p99_ms)} | ${e.notes || ''} |`)
    }
    if (!Object.keys(b).length) out.push('| (none measured) | | | | | | |')
    out.push('')

    const { before = {}, after = {} } = data.census
    out.push('## Code census', '', '| Metric | Before (TS/JS) | After (Rust) |', '|---|---|---|')
    const rows = [
        ['files', 'Files'], ['code_loc', 'Code LOC'], ['comment_pct', 'Comment %'], ['max_file_loc', 'Max file LOC'],
        ['files_over_400', 'Files over 400 LOC'], ['max_nesting', 'Max brace nesting'], ['any_count', '`any` uses'],
        ['ts_suppressions', 'ts-ignore / expect-error'], ['async_fns', 'async keywords'], ['npm_imports', 'npm packages'],
        ['unsafe_blocks', '`unsafe` uses'], ['unwrap_expect', 'unwrap / expect'], ['coverage_pct', 'Coverage %'], ['clippy_warnings', 'Clippy warnings'],
    ]
    for (const [key, label] of rows) out.push(`| ${label} | ${fmt(before[key])} | ${fmt(after[key])} |`)
    out.push('')

    out.push('## Test iterations', '', '| # | Total | Passed | Failed | Coverage % | Clippy | Summary | Fix |', '|---|---|---|---|---|---|---|---|')
    for (const t of data.test_runs) out.push(`| ${t.iteration} | ${t.total} | ${t.passed} | ${t.failed} | ${fmt(t.coverage_pct)} | ${fmt(t.clippy_warnings)} | ${t.failures_summary || ''} | ${t.fix_applied || ''} |`)
    if (!data.test_runs.length) out.push('| (none) | | | | | | | |')
    out.push('')

    out.push('## Parity iterations', '', '| # | Cases | Passed | Max error | Cause | Fix |', '|---|---|---|---|---|---|')
    for (const p of data.parity_runs) out.push(`| ${p.iteration} | ${p.cases_tested} | ${p.cases_passed} | ${fmt(p.max_abs_error)} | ${p.divergence_cause || ''} | ${p.fix_applied || ''} |`)
    if (!data.parity_runs.length) out.push('| (none) | | | | | |')
    out.push('')

    out.push('## Latent bugs, quirks and opportunities', '')
    for (const cat of CATEGORIES) {
        const items = data.opportunities.filter((o) => o.category === cat)
        if (!items.length) continue
        out.push(`### ${cat}`)
        for (const o of items) {
            const where = o.file ? ` (\`${o.file}\`)` : ''
            const decision = o.decision ? ` **Decision:** ${o.decision}` : ''
            out.push(`- **${o.title}**${where}: ${o.description || ''}${decision}`)
        }
        out.push('')
    }
    if (!data.opportunities.length) out.push('(none logged)', '')

    out.push('## Time per phase', '', '| Phase | Minutes |', '|---|---|')
    for (const name of BUCKETS) out.push(`| ${name} | ${round1((data.buckets[name].seconds || 0) / 60)} |`)
    out.push('')
    return out.join('\n')
}

function usage() {
    console.log('Usage: node telemetry.mjs <command> --telemetry FILE [options]\n\nCommands:')
    for (const [name, c] of Object.entries(COMMANDS)) console.log(`  ${name.padEnd(16)} ${c.help}`)
}

function main() {
    const [cmd, ...rest] = process.argv.slice(2)
    if (!cmd || cmd === '--help' || cmd === '-h') return usage()
    const command = COMMANDS[cmd]
    if (!command) {
        usage()
        die(`unknown command: ${cmd}`)
    }
    let values
    try {
        ;({ values } = parseArgs({ args: rest, options: { telemetry: { type: 'string' }, ...command.options }, strict: true }))
    } catch (e) {
        die(e.message)
    }
    need(values.telemetry, 'telemetry')
    if (cmd === 'init') return command.run(values)
    const result = command.run(values, load(values.telemetry))
    if (result) save(values.telemetry, result)
}

main()
