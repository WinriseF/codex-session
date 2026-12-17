# Codex Session

[![SDK checks](https://github.com/WinriseF/codex-session/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/WinriseF/codex-session/actions/workflows/ci.yml) · [简体中文](README.zh-CN.md) · [Developer guide](docs/guide.en.md) · [Changelog](CHANGELOG.md) · [MIT](LICENSE)

Read Codex rollout JSONL locally in Node.js or a desktop browser Worker. Reconcile token counters, locate records by byte range and query many sessions without reopening files. Rust handles the core calculations. One ESM package includes the session engine, TypeScript declarations, Acorn and on-demand WASM for Zstandard, shell grammars and image analysis. No separate runtime packages are needed.

**Local alpha · 0.1.0-alpha.0** is unpublished. Supply UTF-8 JSONL, gzip or Zstandard. Files ending in `.jsonl.gz` or `.jsonl.zst` are decoded automatically. For byte streams, pass `{ input: stream, compression: 'zstd' }`. Default summaries skip image bodies. The SDK never runs logged commands or uploads input. Results can contain private paths. This community project is independent of OpenAI.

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
| Query daily usage, turns, tool intervals and storage | `createTimeline()` → `import`, `query`, `storageRanking` | Normalized timeline samples in WASM |
| Search a detail snapshot repeatedly | `createTraceIndex(snapshot)` from `/audit` | Reusable WASM index with paged line numbers and explicit disposal |
| Locate messages and confirmed file operations | `inspectTrace(input, {query})` | Source ranges and explicit file evidence |
| Inspect tool relationships, shell commands, patches and costs | `@winrisef/codex-session/audit` → `analyzeDetail`, `parseDetail` | JS evidence graph, plus a decoded snapshot with `parseDetail` |
| Compare an edited JSONL copy with its source | `verifyCompaction` from the audit entry | Decoded files and comparison results |
| Load selected messages from decoded JSONL | `indexedRecords(blob)` | One small read window and requested bodies |
| Find repeated inline images and restore original bytes | `scanImages`, `createArchive`, `restoreArchive` | Image positions, hashes and Blob slices |
| Compare screenshots or make a pixel-verified WebP copy | [`/images`](docs/guide.en.md#optional-image-analysis) | Decodes one selected image at a time, outside the archive |
| Follow a verified append-only stream | `createSessionTail()` | Parser state for one source |

## Install locally

After building, create a tarball at the repository root.

```sh
npm pack
```

In a separate project, install that file using `npm install /path/to/winrisef-codex-session-0.1.0-alpha.0.tgz`. Consumers need no Rust toolchain. For a self-contained check, run this ESM example from the built checkout root.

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

Desktop Chrome 158 Worker on Apple M6, synthetic in-memory files, median index time over 12 measured rounds. Both readers returned matching record positions. Run `npm run bench:js` after building.

| Input · records | Streaming JS | WASM SDK |
| --- | ---: | ---: |
| 64 KiB · 16 | 0.083 ms | 0.113 ms |
| 10 MiB · 81,920 | 18.95 ms | 12.40 ms |
| 100 MiB · 25,600 | 47.85 ms | 16.50 ms |

With 100 synthetic files and 100,000 steps, median model filtering took 0.2 ms after import. These measurements exclude disk and rendering. See [methodology](docs/guide.en.md#measurements) and [full results in Chinese](docs/validation.md).

## Scope and verification

Run `npm run verify` for Rust and JS tests, large streams, an offline tarball install and Chrome page and Worker checks. See [contributing](CONTRIBUTING.md) and [third-party notices](THIRD_PARTY_NOTICES.txt).

The [migration guide](docs/migration.md) describes a reference application and optional integration steps. The SDK builds and runs independently. See the [roadmap](ROADMAP.md) for release checks. Include only synthetic fixtures in issue reports.
