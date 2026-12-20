# Developer guide

[Home](../README.md) · [Chinese API reference](api.md) · [Validation data](validation.md) · [Changes](../CHANGELOG.md)

## Upgrading from the stable release

To upgrade from 0.2.0, install `@winrisef/codex-session@0.3.0-rc.1` explicitly. This is the `next` release candidate. Use `latest` for the stable channel. Deploy all static SDK files together, including `session.wasm`, the module Workers and the shell grammars. Discard derived timeline, detail and search caches and reimport the original inputs.

The root, `/audit` and `/images` entries remain available. The new [standalone analytics](#standalone-analytics) entry works on existing data. When migrating a dashboard, use the SDK's returned tool and process IDs, check `pricingConflict` before displaying costs and verify the final edited Blob before export.

## Local execution and trust

The caller supplies UTF-8 JSONL as a `Uint8Array`, `Blob`, `File`, `ReadableStream<Uint8Array>` or `AsyncIterable<Uint8Array>`. A Node read stream implements the last interface. Each operation consumes its input. Open a fresh stream for a second operation. No API interprets a string as a file path or fetches references found inside a log.

The SDK loads its own `session.wasm` relative to the JS modules. Use the `wasm` option with a trusted URL, bytes, ArrayBuffer or compiled WebAssembly.Module to override the location. Supply bytes for offline use. The default build uses SIMD128. A checkout can produce a scalar variant with `CODEX_SESSION_SIMD=0 npm run build`. Replace all JS and WASM assets together.

Only share synthetic fixtures. Even a summary can contain working directories, repository branches and session identifiers.

## Streaming compression

Named Files ending in `.jsonl.gz` or `.jsonl.zst` are detected automatically. Wrap streams and buffers as `{ input: stream, compression: 'zstd', maxDecodedBytes: 1024 ** 3 }` or choose `gzip`. Use `none` to override an already decoded File. The optional byte limit applies to each decoded input. Browser Zstd loads `zstd.wasm` lazily. Node 24 prefers native Zstd. For large local archives, try a read stream with `highWaterMark: 1024 * 1024`. The native Node decoder uses 2 MiB output chunks and a read-ahead threshold of two chunks. For Zstd Files and Blobs of at least 1 MiB, the SDK requests 1 MiB pages when the stream supports BYOB and sets the compressed input high-water mark to 2 MiB. Set `zstdWasm` on the wrapper to supply a trusted decoder URL, module or bytes. Zstd accepts concatenated frames with windows up to 8 MiB and no external dictionaries. Gzip uses DecompressionStream.

For Blob and File inputs the reader compares the physical bytes received with `size` before decoding. A mismatch raises `INPUT_READ` and leaves any previous entry for that source intact. A caller-supplied `sizeBytes` affects storage statistics only. For large Node files, prefer `createReadStream`. If random access is needed, compare `Blob.size` with the file length reported by `stat`, especially above 4 GiB.

Database storage uses physical input bytes by default. Offsets and progress use decoded bytes. Each append needs a complete compressed stream. Corrupt input can raise `DECOMPRESSION_FAILED` after earlier scan batches have been delivered. Wait for successful completion before committing scan results.

## Inspect a file

Use `await engine.inspect(input)` for metadata, diagnostics, a record inventory and explicit timing distributions without token reconciliation. To include the same measurements in a summary, set `includeInspection: true` on summarize, summarizeMany, createSessionDatabase or createSessionTail. Read `summary.inspection` after a single pass. This option defaults to off.

Inventory levels overlap. Each bucket counts decoded row bytes including line endings, excluding the BOM, blank lines and invalid records. Each level supports 256 labels of up to 256 UTF-8 bytes each. Recorded timing uses the last valid explicit value per field per terminal turn ID for task_complete and turn_aborted. Missing IDs are counted separately. Percentiles use nearest rank. Up to 100,000 distinct IDs and 8 MiB of ID text are allowed.

## One source

Run the Node examples in this guide from the built checkout. The synthetic fixture contains a legacy sample and a matching response. The SDK counts the pair once.

```js
import { createEngine } from '@winrisef/codex-session'
import { readFile } from 'node:fs/promises'

const file = new Blob([await readFile('tests/fixtures/usage.jsonl')])
const engine = await createEngine()
try {
  const { tokenUsage, diagnostics } = await engine.summarize(file)
  console.log(tokenUsage.total?.total, diagnostics.warningCount) // 150 0
  for await (const batch of engine.scan(file)) {
    for (const row of batch.records) {
      if (row.type !== 'token_usage_record') continue
      const bytes = file.slice(row.byteStart, row.byteEnd)
      console.log(row.line, bytes.size)
    }
  }
} finally {
  engine.dispose()
}
```

`summarize` returns metadata, byte and line counts, diagnostics and token usage. `scan` streams batches of record locations. Stop iteration with `break` or explicitly close the iterator. A single engine runs one operation at a time. Use `signal` to cancel and `onProgress(bytesRead)` for occasional progress updates. Release the engine when done.

Physical line and nonempty record sequence start at one. `byteStart` and `byteEnd` form a zero-based half-open range excluding a leading BOM and the line terminator. `lineEnd` includes the terminator. Positions refer to the decoded byte stream if a host decompresses a source. Invalid nonempty lines receive positions and a diagnostic. Empty lines have no index entry. A summary with no recognized events fails with `NO_CODEX_RECORDS`.

### Read the counters

- `tokenUsage.status` is `available`, `missing` or `invalid`. Check `complete` for damaged or incomplete evidence. A fork or subagent may have `scope` set to `possibly-inherited`.
- `total` is the selected cumulative count or a reconstruction from samples. `totalSource` and `totalRef` distinguish them. `stepTotals` sums reconciled steps. Cumulative records can omit category breakdowns. `unallocatedTokens` is the positive gap between the selected total and the step sum, or null when no total exists.
- Conflicting usage, turn or model evidence for a repeated response ID raises `TOKEN_RESPONSE_CONFLICT` and marks usage incomplete. A new turn clears turn-specific model and directory defaults.
- Valid response IDs deduplicate repeated responses. A legacy sample pairs once with a response in the same turn when all six recorded counters match. `sourceRef` and `responseRef` preserve their locations. Cached input is part of input. Reasoning output is part of output. Both derived differences clamp at zero.
- `meta.models` includes metadata, context and response models. Map `meta.turnModelIndices` into that list for distinct context models in first-seen order. Never infer a missing response model from a later step.
- `diagnostics.count` includes informational resets. `warningCount` excludes them even when `maxDiagnostics` is zero. Earlier custom WASM binaries may omit the warning count, severity or turn indices. Upgrade the binary before relying on those fields.

## Batch or resident queries

Use `summarizeMany` for independent summaries in completion order. Supply an array of inputs or synchronous factories receiving an abort signal. The result includes the original `index` and either `summary` or `error`. Concurrency may be 1 or 2, default 2. Reading overlaps while waiting on input. No extra thread is created. For large outputs, consume and release each summary promptly.

Use `createSessionDatabase` when users change filters repeatedly. Import serially, then query synchronously on the same instance. Run the database on a dedicated Worker for responsive desktop interaction.

```js
import { createSessionDatabase } from '@winrisef/codex-session'
import { createReadStream } from 'node:fs'

const db = await createSessionDatabase()
try {
  const input = () => createReadStream('tests/fixtures/usage.jsonl')
  await db.import([{ sourceId: 'one', input }, { sourceId: 'two', input }])
  console.log(db.query({ project: '/work/demo' }).totalTokens) // 300
  console.log(db.storageRanking({ limit: 1 })[0].sourceId) // one
  console.log(db.sessionDetail('two', { offset: 0, limit: 5 }).stepCount) // 1
  db.remove('one')
  db.clear()
} finally {
  db.dispose()
}
```

| Method | Behavior |
| --- | --- |
| `import(sources, options)` | Each source has a stable `sourceId`, `input` or input factory and optional `sizeBytes`. Use original storage size for a compressed file. Default size is physical input bytes. Progress receives file index and bytes. The first failure stops the batch. Previous commits survive and the failed source retains its prior version. |
| `query(filter)` | Returns counts of files, missing or incomplete usage and steps, plus `stepTotals`, `unallocatedTokens`, `totalTokens` and `storage`. No file reads occur during a query. |
| `storageRanking(options)` | Returns IDs and sizes in descending size order, then ascending UTF-8 ID order. Default page size is 10. |
| `sessionDetail(id, options)` | Returns the summary header, file size, step count and a separate page of steps. Default page size is 100. Missing IDs return null. Both paging methods use a zero-based `offset` and a `limit` up to 1,000. |
| `remove(id)`, `clear()`, `dispose()` | Remove a key, drop the current instance for reuse with a fresh empty database, or permanently close and cancel outstanding work. Reloading a page or terminating the Worker loses the data. |

`minBytes` is inclusive and `maxBytes` exclusive. `project` matches a working directory exactly. `model` matches an exact model name. File membership considers the metadata and all steps, with each condition evaluated at file scope. Each file contributes its storage once. A token step must satisfy all filters together. Missing directories fall back to the file directory. Unallocated tokens only contribute without a project or model filter. No matching token evidence gives a null total.

Storage includes total, average, median, nearest-rank P95, maximum and counts and bytes for files at least 100 MiB. Histogram upper bounds are 1, 10, 50, 100, 500 and 1,024 MiB, then infinity. Each interval includes the lower bound only. An empty selection has null average, median, P95 and maximum.

## Append-only input

Use `createSessionTail` for one live source. The offset must equal `tail.bytesRead` before each call. The caller must guarantee that every byte before it is unchanged. A filename, size or timestamp alone cannot prove this. Rebuild on truncation, replacement or uncertain identity.

```js
import { createSessionTail } from '@winrisef/codex-session'
import { readFile } from 'node:fs/promises'

const bytes = await readFile('tests/fixtures/usage.jsonl')
const tail = await createSessionTail()
try {
  await tail.append(0, bytes.subarray(0, 17))
  const snapshot = await tail.append(tail.bytesRead, bytes.subarray(17))
  console.log(snapshot.tokenUsage.steps.length) // 1
} finally {
  tail.dispose()
}
```

Each snapshot provisionally ends the last line and returns a full summary, or null before a recognized record. Only new bytes are parsed. Snapshot work still grows with prior steps. An offset mismatch consumes nothing. Failure after reading starts invalidates the tail. Replay into a new tail. Tail and database instances do not automatically synchronize.

## Browser deployment

The packaged [HTML page](../examples/worker/index.html) starts the [module Worker](../examples/worker/worker.js). The Worker holds one database and posts aggregate results. This demo clears its selection on a failed load. The SDK itself commits one file at a time.

### Precompressed assets

Run `npm run build:static` in the SDK checkout and deploy `target/static/sdk/` as a directory. If your installed package includes the static builder, run the following command in your app with Node.js 24. Choose an empty directory because the builder overwrites matching files.

```sh
node node_modules/@winrisef/codex-session/scripts/build-static.mjs public/session/sdk
```

Use the original module URLs. The builder writes the originals plus Brotli quality 11 copies of JS and WASM. It copies the three `.wasm.gz` grammars unchanged. Configure your host to negotiate `Accept-Encoding`, serve the `.br` copy with `Content-Encoding: br` when supported and fall back to the original otherwise. Keep the original MIME type (including `application/wasm`) and send `Vary: Accept-Encoding` on both responses.

### Plain static assets

From an application with the package installed, copy into a dedicated static directory before building.

```sh
mkdir -p public/session/sdk
cp node_modules/@winrisef/codex-session/examples/worker/{index.html,worker.js} public/session/
cp node_modules/@winrisef/codex-session/dist/*.js node_modules/@winrisef/codex-session/dist/*.wasm public/session/sdk/
# The root entry also imports modules from this directory
cp -R node_modules/@winrisef/codex-session/dist/audit public/session/sdk/
```

Use Bash or Zsh for these commands. Serve the application over HTTP and open `/session/index.html`. This layout worked with Next.js 16.4.6 (Pages Router, webpack) and Vite 8.2.1 production builds on desktop Chrome 158. These checks used static files, with no automatic bundler rewriting of WASM imports. When hosting below a prefix, adjust the page URL accordingly. A missing module, HTML fallback or stale WASM can cause initialization failure. Check the Worker network log for all JS files and a valid `session.wasm` response with `application/wasm`.

## Boundaries and errors

| Resource | Default or upper bound |
| --- | --- |
| WASM input slice | 64 KiB per call. File offsets remain safe integers above 4 GiB. |
| Parser | Depth 128, selected string 16 KiB of source, literal 256 bytes. Skipped image data can be much larger. |
| Per source | 100,000 valid samples before pairing, 16 MiB of sample text and response IDs, 1,024 distinct model names. Lower the count with `maxSamples`. |
| Diagnostics | `maxDiagnostics` defaults to 32, maximum 1,024. Counts still cover all occurrences. |
| Database | 10,000 file identities up to 4,096 UTF-8 bytes each. A serialized command fits in 64 KiB. Summary accounting allows 128 MiB, charging repeated text per step. Actual peak memory includes temporary buffers, allocator overhead and JS output. |

Catch `SessionError` by `code`. `WASM_INIT` indicates a load or ABI problem. Recreate state after a `WASM_RUNTIME` trap. `INPUT_READ` reports an input failure. `ENGINE_BUSY` requires waiting for the current operation. `DISPOSED` requires a new instance. `ABORTED` indicates cancellation. `OFFSET_MISMATCH` protects append order. Check budgets for `RESOURCE_LIMIT` and avoid precision loss on `UNSAFE_INTEGER`. Per-line diagnostics are separate from these task errors.

## Architecture and integration

The native `codex-session-core` crate owns JSON validation, byte offsets, reconciliation and aggregation. `codex-session-wasm` manages the input buffer and encodes results. TypeScript adapts streams, yields periodically and handles cancellation. Index batches use a 28-byte header with offsets and tags. One-shot summaries page steps internally and assemble the complete JS result. Resident imports move the vectors into Rust storage and only encode requested results.

Keep source access, cache invalidation, local time, price tables and presentation in the host. The SDK reconciles usage and applies the supplied rates. During migration compare stable counters, original byte ranges and severity on synthetic fixtures. Version caches when the output changes. Use the timeline for tool execution windows and first response latency. Use inspectTrace to locate user and assistant messages and explicit file evidence. The host controls display and any additional shell semantics. Keep a fallback for records beyond projection limits.

## Measurements

For current builds, [verify the same local inputs](validation.md#本地对账) before measuring. With at least one log of 1 GiB or larger, run `CODEX_SESSION_BENCH_MODES=import,files npm run bench:real -- /path/to/rollouts /path/to/baseline/dist dist`. Use only trusted local builds. Compare the five-run medians for a sequential import and a file search independently. Keep private reports local.

The [historical benchmark](validation.md#摘要解析速度与峰值内存) compares v0.2.0 with the [previous TypeScript parser](https://github.com/WinriseF/2025-blog-public/tree/6e4cc131498edea36d2181e00b0c95b8969329ea/src/lib/codex-session). All inputs are synthetic. The two tests on Apple M6 measure different parts of summary parsing.

- **In-memory parsing** uses Chrome 159.0.8154.110 in a module Worker. The benchmark rotates execution order, warms up twice and times 12 rounds. It compares the old summary pipeline (`full`), a streaming reader that keeps only metadata and usage (`jsUsage`) and `engine.summarize` (`summary`). The three paths agree on record counts, usage totals and per-step token fields. Speedup is the median baseline time divided by the median SDK time. The separate `jsIndex` and `wasmIndex` timings measure record offsets only.
- **Disk reads and memory** use Node.js 24.22.1 with a 64 KiB log and one extra record containing a simulated inline image. Each method runs in a fresh process with both implementations loaded. The test alternates order, discards the first pair and takes the median of five runs. Elapsed time includes reading the file. Peak RSS covers the whole process, including JS, WASM and I/O buffers. With a 200 MiB field, elapsed time fell from 181.07 to 64.13 ms and peak RSS from 836.17 to 118.64 MiB. The SDK streams past the image string when computing usage.

To reproduce, run `npm run build` in the SDK checkout. Run `npm run bench:js` to compare indexing times. For both summary tests, [bundle the reference parser](validation.md#复现) and pass the same trusted module to `npm run bench:js -- /path/to/baseline.mjs` and `node scripts/compare-blob.mjs /path/to/baseline.mjs`. See the [full results](validation.md#摘要解析速度与峰值内存).

### Resident queries

The following query measurements come from a separate Chrome 158 run.

`npm run bench:database` opens 100 synthetic sources once, with 1,000 steps and four models per source. After 10 warm-up queries, 100 filters each counted 25,000 matching steps. Worker import took 35.9 ms, queries took 0.2 ms median and 0.3 ms P95. WASM linear memory was 22,740,992 bytes both after import and after querying. This excludes JS memory, disk and rendering. See [validation](validation.md) for additional workloads and [contributing](../CONTRIBUTING.md) for verification commands.

## Timelines, selective reads and archives

`createTimeline()` owns a separate calendar index. Run `const result = await timeline.analyze(file)` once and submit `timeline.put(timelineFile(id, result))`. Cache the returned TimelineFile to reuse it via put. Query with dateFrom, dateTo (inclusive local dates), project, model, minBytes or maxBytes (exclusive). Override day and project for application policy. The default timeline recognizes direct literal tool calls in Rust and uses bundled Acorn to parse complex syntax. Rust handles static expansion, including per-input stored helpers. If a script contains unsupported syntax, the entire script goes through the general decoder to preserve call order and bindings. Pass decodeExec: false to disable it or supply a static callback. Bounded static expansion covers local functions, destructuring, literal arrays, map/filter, Promise.all and for..of. Expansion and call counts are capped at 128 per script. Unknown branches can be omitted. Compare opaqueExecs with execCount to measure coverage. Never execute logged code. Check truncatedFields, opaqueExecs, partialExecs, unlinkedContinuations and unlinkedResults. A single remaining running command in the same turn can be matched when a continuation lacks an ID. Keep one writer per ID when using follow. Appending a verified suffix recomputes associations and replaces the resident snapshot. The timeline accepts 64 MiB per command and stores up to 128 MiB of encoded facts.

The built-in decoder keeps scalars and string patterns per input and evicts the least recently used keys at capacity. It recognizes single function expressions stored in earlier cells and invoked with `eval(load(key))` by walking syntax trees only. Unknown dynamic scripts stay opaque. Proven data-only statements do not increment `opaqueExecs`. A provisional last line affects only its current snapshot. The limits are 128 keys, 1,048,576 UTF-16 code units total and 16,384 per helper. Standalone `decodeExecSource` starts fresh on each call.

`partialExecs` counts outer scripts that identify tools through stored helpers with unresolved string interpolations. Affected arguments stay unknown. These scripts are excluded from `opaqueExecs`. Detail reports one `EXEC_PARTIAL_INPUT` diagnostic at the first occurrence. When a command prints output followed by its session ID, the completion header, output and numeric ID must occupy three separate blocks.

A namespaced cell ID identifies a script. A shell session ID identifies a process. A shared result can be linked to its batch without proving any child succeeded. The same missing task may affect both `unlinkedContinuations` and `unlinkedResults`. Inspect `summary.tokenUsage.complete` independently. Refresh existing caches and deploy the matching JavaScript and WASM assets together.

Repeated call IDs can refer to distinct tool and process objects. Use their returned IDs for links. Overlapping calls with an ambiguous result report `TOOL_RESULT_AMBIGUOUS`. Plain command output cannot supply runner headers. A completed script may print a structured process result, including a nonzero exit code. The wrapper alone cannot prove success. Late terminal events stay with their own turn. Date filters include out-of-order steps and turns. An explicit zero duration stays zero and does not contribute to throughput.

A model filter includes only turns with that model in response statistics. Turns with no model remain in the unfiltered totals. Rebuild older TimelineFile caches from source. Timeline and audit share explicit tool durations, including zero, and ignore unrelated metadata. Step totals clip execution intervals to step boundaries.

The single-file result includes activity and performance aggregates. Query results include `cacheRate` (cached input divided by input) and `outputPerStep` (turn output divided by the corresponding request count). Both return null for a zero denominator. The host supplies project keys. Rust assigns storage to one primary project per file and attributes tokens per step.

Use `await timeline.importFiles([{sourceId, input}], {concurrency: 'auto'})` for independent Files or Blobs with unique IDs. Specify compression on each unnamed compressed Blob. Results follow input order. Each item contains a report or `{sourceId, error}`. Successful files replace previous entries as they finish. Cache entries from the synchronous `onFile(index, entry, report)` callback. Progress reports the input index and decoded bytes for that file. Cancellation keeps completed writes.

Auto mode tries one helper for two or more files totaling at least 8 MiB unless the runtime reports at most two logical CPUs or at most 4 GiB of device memory. Use 1 to disable parallel reads or 2 to bypass those hints. Files of 256 MiB or more stay on the resident lane. Custom decoder functions and unavailable helpers use the local reader. Set maxDecodedBytes and maxSamples to limit work per file. Deploy both `timeline-batch.js` and `timeline-worker.js` beside the other SDK assets.

For sequential import, use `await timeline.import([{sourceId, input}])`. Each successful source replaces its previous revision. Concurrent writes during import or append fail with ENGINE_BUSY. The compact per-file reports distinguish usage completeness from opaque or truncated tool data. Query storage and request a page with `timeline.storageRanking({dateFrom, offset, limit})` using the same filters. A later suffix that invalidates the only provisional record removes the follower's previous totals.

`inspectTrace(input, {query, maxMatches})` searches nonempty user and assistant messages by lowercase substring, including event mirrors as separate physical records. It returns locations, never message bodies. The default page holds up to 1,000 hits. Check matchingMessages, invalidRecords and truncatedRecords. It also returns explicit read_file calls with unambiguous structured success results and successful patch_apply_end changes. File evidence is independent of the query. Treat paths as untrusted labels.

`indexedRecords(blob)` reads headers from decoded JSONL and exposes a lazy read method. `scanImages(blob)` fingerprints literal inline Base64 image URLs under recognized media keys, with separate raw and binary hashes. `createArchive([{id, blob}])` shares identical URL strings within or across files. It preserves all bytes including malformed lines. `restoreArchive(blob)` checks the manifest and each reconstructed file before returning Blob objects. Default output budget is 16 GiB. IDs are opaque, untrusted labels. Integrity checks do not authenticate the author. Archives contain private data and apply no redaction, encryption or image transcoding.

The three media and archive functions accept `{hash: 'wasm'}` as their second argument. The default `'auto'` uses streaming Node SHA-256 where available. Browsers use the Rust implementation. Both paths use Rust for Base64 validation and archive planning. Packing only hashes the original ranges and the file. Scanning also hashes decoded image bytes.

## Standalone analytics

Import `@winrisef/codex-session/analytics` to work synchronously with existing results. Loading this entry does not instantiate WASM. From the `importFiles` callback, pass the source metadata, entry and report to `sessionCard({key, file}, entry, report)`. A missing or empty normalized file project falls back to the project with the most steps. Ties go to the first project to reach that count.

For pricing, pass the same entry and card to `usageBuckets(entry, card, catalog)` from `/audit`. Grouping uses the local day, project and explicit step model. Inferred models are display hints only. The standalone `usageBreakdown` aggregates the resulting buckets. Recreate `collectionQuery(timeline, index)` after modifying the index. Timeline token ranking takes the larger of the recorded total and a positive step sum without changing the recorded counter used for pricing.

## Optional image analysis

Import `analyzeImage`, `analyzeInlineImage` and `compareImageSignatures` from `@winrisef/codex-session/images`. Only pixel analysis loads `images.wasm`. Group the results of `scanImages(blob)` by `binarySha256` and call `await analyzeInlineImage(blob, occurrence, {webp: true})` once per group on the same immutable source. Use `analyzeImage(source, options)` for static PNG, JPEG, WebP bytes or straight 8-bit `{width, height, rgba}`. The limits are 32 MiB encoded, 64 MiB raw, 16,383 pixels per side and 16,777,216 pixels total. Animated images and 16-bit PNGs are unsupported. Use a Worker and process images sequentially. Abort signals are checked outside synchronous codec calls.

Each result has width, height, hash, mean and savedBytes. The optional WebP is decoded and compared channel by channel against the decoded pixels. Keep it for space savings only when savedBytes is positive. Metadata, orientation and color profiles are omitted. CSAR1 always preserves the original. Compare two results with `compareImageSignatures(a, b)`. A difference hash distance up to 6, mean channel delta up to 12 and aspect ratio change up to 2% flag a review candidate. Never delete images based on these hints.

## Detailed audit

Use `@winrisef/codex-session/audit` (ESM with top-level await) or the static module `./sdk/audit/index.js`. The root timeline and summary API do not load this entry. Timeline storage includes top5Bytes and top10Bytes. Pass largest, smallest, newest, oldest, steps, duration or tokens as the storageRanking order before pagination.

- `analyzeDetail(input, options)` consumes one stream. Rust emits both timeline events and record locations in one pass. The SDK keeps projected records and a JS evidence graph. The default body limit per needed record is 64 MiB, adjustable via maxRecordBytes up to 512 MiB. Set maxDecodedBytes on untrusted input. Offsets refer to decoded JSONL and source.size counts physical bytes.
- `parseDetail(file, options)` also keeps a decoded snapshot for searchTrace, inspectTrace and conversation export. It defaults to 8 GiB decoded and allows 512 MiB per requested body. The audit inspectTrace accepts a snapshot and a trace event.
- `commandStats.count` counts visible commands. Successful and failed counts apply once per process with visible commands. Interruptions count as failures. With `shell: false` the command count is zero and outcomes cover all processes.
- `searchFile({file, query, mode: 'files'})` requests file evidence only. `exportCommands(file, commandSources(result.activity.tools))` extracts static commands in order. Import `commandSources` from `/analytics`. Inspect one event with `inspectEvent(file, event)` to combine its references in the supplied order, with up to 100 attachments.
- Call `searchTrace(snapshot, query)` once or `await createTraceIndex(snapshot, {maxBytes})` for repeated searches. The latter retains lowercase visible fields in a separate WASM instance. The default trigram strategy prunes candidate groups within the budget and verifies exact matches. Fields totaling less than 256 KiB, insufficient space, queries shorter than three UTF-8 bytes or `strategy: 'linear'` use sequential matching. Each `index.search(query, {offset, limit})` returns `{total, lines}` in source order. The default page holds 100 lines, up to 10,000. The logical index budget defaults to 96 MiB and is capped at 512 MiB. Call `index.dispose()` when done.
- Check result.diagnostics and coverage for unknowns, truncation and unmatched calls. Keep the bundled Bash, PowerShell and CMD grammars as `.wasm.gz` alongside `web-tree-sitter.wasm`. Set shell to false to omit shell inference or supply a trusted absolute shellBaseUrl ending in a slash. Use a Worker for large files.
- Pass a PriceCatalog to `estimateApiCost(result.tokenUsage, catalog)`. Missing evidence can yield undefined. Use `verifyCompaction(file)` to check an edited JSONL copy. Review checks before saving. Edits can discard information even if equal is true. Use the root archive API for byte-exact restoration.

A step with a positive total and no input/output split is unpriced. A mismatch in billable categories at equal totals sets `pricingConflict` in usage and timeline snapshots. Refresh old snapshots before grouping. Final compaction checks include usage scope, parent identity and a separate pass over the exported file to verify retained attachments.

For manual edits, keep the `sourceFingerprint` returned by `scanSessionCompression(file)`. The call to `prepare(file, scan, edits)` reuses the fingerprint for the same immutable File and checks the bytes of a reopened file. On `SOURCE_MISMATCH`, rescan and rebuild the plan. This includes older scans without a fingerprint. The size and XXH64 detect stale input and provide no authentication. Rust preserves original JSON number literals in edits and duplicate checks. Each selected rule counts once per row. Attachment indices are zero-based. Invalid indices on selected rows raise `RangeError` before any caller-owned edits are committed.

The audit entry uses the private audit_v1 export in the matching session.wasm. Replace the JS and WASM files together. Rust projects selected record bodies, associates tools, orders trace events and applies compaction edits while preserving original numeric tokens. JavaScript reads the shell grammar trees, restores shared references and assembles Blob slices. The typed control channel limits individual JSON commands to 64 MiB. Selected record bodies have a separate paged input channel. Large, uncompressed Blobs can reuse a read buffer when their streams support BYOB. Use the root timeline for low-memory aggregate queries.
