# Codex Session

[![SDK checks](https://github.com/WinriseF/codex-session/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/WinriseF/codex-session/actions/workflows/ci.yml) · [简体中文](README.zh-CN.md) · [Developer guide](docs/guide.en.md) · [Changelog](CHANGELOG.md) · [MIT](LICENSE)

Read Codex rollout JSONL locally in Node.js or a desktop browser Worker. Count tokens across old and new log formats, locate records by byte range and query many sessions without reopening files. Rust handles the core calculations. One ESM package includes the session engine, TypeScript declarations, Acorn and on-demand WASM for Zstandard, shell grammars and image analysis. No separate runtime packages are needed.

Rust applications can use the [native streaming reader](docs/native.md) from this workspace for JSONL, Gzip and Zstd inputs.

**0.3.1** restores file changes, async messages and MCP tool outcomes in paginated logs. It also fixes search results after files move or change. When upgrading from 0.3.0, reimport the original logs and rebuild search indexes. See the [release notes](CHANGELOG.md) and [upgrade guide](docs/guide.en.md#upgrading-from-the-stable-release).

## Installation

```sh
npm install --save-exact @winrisef/codex-session@0.3.1
```

The [npm package](https://www.npmjs.com/package/@winrisef/codex-session) includes prebuilt WASM and TypeScript declarations. Consumers need no Rust toolchain.

Supply UTF-8 JSONL, gzip or Zstandard. Files ending in `.jsonl.gz` or `.jsonl.zst` are decoded automatically. For byte streams, pass `{ input: stream, compression: 'zstd' }`. Default summaries skip image bodies. The SDK never runs logged commands or uploads input. Results can contain private paths. This community project is independent of OpenAI.

Use the root entry for repeated timeline queries. The optional [audit entry](docs/guide.en.md#detailed-audit) runs tool and process joins, message pairing, path grouping, patch statistics, pricing and compaction rules in Rust. TypeScript connects file streams, Acorn and Tree-sitter and materializes detailed results.

## Run the demo

From a checkout with rustup, Clang with wasm32 support, Node.js 24 and npm 11, run

```sh
npm ci
npm run build
npm run demo
```

Open the printed loopback URL in desktop Chrome. Choose **Load sample** to see 400 tokens across two files. Enter `model-a` and choose **Query** to see 150. **Clear** removes the summaries. Stop the server with Ctrl+C. The [page](examples/worker/index.html) and [Worker](examples/worker/worker.js) are included in the package.

## Choose an API

| Task | Entry point | What stays in memory |
| --- | --- | --- |
| Get metadata and token evidence | `createEngine()` → `summarize(input)` | JS summary with steps |
| Count record types and measure reported latency | `engine.inspect(input)` | Per-type counts and timing distributions, no step ledger |
| Locate records without loading bodies | `engine.scan(input)` | Batches as consumed |
| Process independent files once | `summarizeMany(inputs)` | Up to two outstanding tasks |
| Repeatedly filter and rank files | `createSessionDatabase()` | Per-file summaries and steps in WASM |
| Query daily usage, turns, tool intervals and storage | `createTimeline()` → `importFiles` or `import`, `query`, `storageRanking` | Normalized timeline samples in WASM |
| Build cards, usage breakdowns and command lists | `sessionCard`, `usageBreakdown`, `commandRows` from [`/analytics`](docs/guide.en.md#standalone-analytics) | Existing JS values, no WASM initialization |
| Find files, tools and messages | `searchFile` from `/audit` | Counts and matching lines, with an optional in-memory index |
| Search a detail snapshot repeatedly | `createTraceIndex(snapshot)` from `/audit` | Reusable WASM index with paged line numbers and explicit disposal |
| Locate messages and confirmed file operations | `inspectTrace(input, {query})` | Source ranges and explicit file evidence |
| Inspect tool relationships, shell commands, patches and costs | `@winrisef/codex-session/audit` → `analyzeDetail`, `parseDetail` | JS evidence graph, plus a decoded snapshot with `parseDetail` |
| Compare an edited JSONL copy with its source | `verifyCompaction` from the audit entry | Decoded files and comparison results |
| Load selected messages from decoded JSONL | `indexedRecords(blob)` | One small read window and requested bodies |
| Find repeated inline images and restore original bytes | `scanImages`, `createArchive`, `restoreArchive` | Image positions, hashes and Blob slices |
| Compare screenshots or make a pixel-verified WebP copy | [`/images`](docs/guide.en.md#optional-image-analysis) | Decodes one selected image at a time, outside the archive |
| Follow a verified append-only stream | `createSessionTail()` | Parser state for one source |

## Node.js example

Run this ESM example from the built checkout root or replace the fixture path with your own JSONL file.

```js
import { createReadStream } from 'node:fs'
import { createSessionDatabase } from '@winrisef/codex-session'

const db = await createSessionDatabase()
try {
  await db.import([{
    sourceId: 'demo',
    input: () => createReadStream('tests/fixtures/usage.jsonl')
  }])
  console.log(db.query({ model: 'model-a' }).totalTokens) // 150
  console.log(db.sessionDetail('demo', { limit: 1 }).steps.length) // 1
} finally {
  db.dispose()
}
```

Use stable unique file IDs. A successful reimport replaces that whole file. A database holds up to 10,000 sources within a 128 MiB logical summary budget. Reloading the page or stopping the Worker loses its state. See [limits, errors and deployment](docs/guide.en.md).

## Data flow

```text
File / Blob / Node stream
            │
   TypeScript SDK  ──  64 KiB  ──▶  session-wasm  ──▶  session-core
            ▲                                               │
            └────  metrics / pages / byte ranges  ◀─────────┘
```

The host owns file access, scheduling and presentation. Browser Zstandard loads a separate `zstd.wasm` on demand. For repeated queries, create one database inside a long-lived Worker. Each query returns metrics or a page of results. Keep the original file if you need to retrieve text later.

## Measured performance

On an Apple M6, a Chrome Worker imported **90 session files (4.21 GiB) in 5.56 seconds** including the first summary query. Throughput averaged **774 MiB/s**.

| Task | Runtime | Time | Peak memory |
| --- | --- | ---: | ---: |
| Import 4.21 GiB and run the first query | Chrome 159 Worker | 5.56 s | 355 MiB |
| Import 4.21 GiB and run the first query | Node.js 24 | 6.11 s | 207 MiB |
| Analyze one 2.79 GiB file in detail | Chrome 159 Worker | 6.30 s | 430 MiB |
| Analyze one 2.79 GiB file in detail | Node.js 24 | 4.84 s | 425 MiB |
| Search file paths in the 2.79 GiB session | Node.js 24 | 4.56 s | 281 MiB |

Once the data was in memory, Node.js ran **40 queries in 9 ms**, averaging **0.225 ms per query**. Fetching 7,000 pages of file rankings across seven sort orders took **20 ms**. Both tests ran without reopening files.

Results are medians of five local runs with `0.3.1`. [Benchmark details](docs/guide.en.md#measurements)

## Scope and verification

[Release checks](docs/validation.md#版本验收记录) cover all four JS entries. Both scalar and SIMD builds passed 449 JS tests each. Rust passed 108 tests in each of the debug and release profiles with all features enabled.

Run `npm run verify` for Rust and JS tests, large streams, an offline tarball install and Chrome page and Worker checks. See [contributing](CONTRIBUTING.md) and [third-party notices](THIRD_PARTY_NOTICES.txt).

The [integration guide](docs/migration.md) covers SDK responsibilities, host-side caching and migration checks. See the [roadmap](ROADMAP.md) for release checks. Include only synthetic fixtures in issue reports.
