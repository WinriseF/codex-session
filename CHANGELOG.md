# Changelog

## 0.3.1 · 2026-12-20

- Include async assistant messages and user questions from paginated history in detail views, searches and exports. Keep ordinary response mirrors out of the message count.
- Use matching MCP completion records to recover direct tool outcomes without adding calls. Conflicts stay unknown.
- Restrict old path matches to the patch that moved the file. Isolate search indexes when a file is reopened with the same size and timestamp, and discard pending index entries removed by a refresh.
- Restore file changes in paginated Codex sessions. File audits, path searches and trace evidence now include successful `FileChange` completion records alongside legacy patches. Rebuild file reports and search indexes from the original input after upgrading.

## 0.3.0

This release adds the standalone `/analytics` entry, updates token and tool tracking, and speeds up large browser imports. See the [upgrade guide](docs/guide.en.md#upgrading-from-the-stable-release) and [local measurements](docs/guide.en.md#measurements).

### Changes since 0.3.0-rc.1

- Select the requested ranking page in Rust before sorting it. Ties use physical size and source ID to keep adjacent pages consistent.
- Stop waiting for stalled Blob reads when cancelling archive restoration, edits, attachment checks and indexed record reads. Cancelled edits preserve the last successful cache.
- Honor cancellation from the final compression scan progress callback and during event inspection.
- Handle a shared trace index failure even when the caller cancels the search immediately. The next search can rebuild the index.
- Add repeatable checks for all four public entries against the published RC. The release comparison uses identical input prefixes and verifies results before reporting medians.

## 0.3.0-rc.1 · 2026-12-20

The first release candidate was published on `next` as `@winrisef/codex-session@0.3.0-rc.1`.

### Upgrading from 0.2.0

- Deploy all JS, WASM and compressed grammar assets from this build together. Rebuild saved timeline snapshots, detail data and file indexes from the original inputs.
- Use `@winrisef/codex-session/analytics` for synchronous analysis of existing results without loading WASM.
- `parseDetail` and `analyzeDetail` now return inferred models, performance metrics, command statistics and optional cost alongside the evidence graph. `searchTrace` accepts streaming inputs. `estimateApiCost` accepts a narrower set of usage fields and checks pricing conflicts.
- See the [upgrade guide](docs/guide.en.md#upgrading-from-the-stable-release) and [release checks](docs/validation.md#版本验收记录).

### Performance and memory

- In browsers, transfer detail commands, process output and trace previews as length-prefixed UTF-8 alongside page metadata. Node keeps the JSON page reader. Keep the JS and WASM assets from the same build.
- Start local timeline imports while the helper Worker initializes. Stop an unused helper as soon as the batch finishes and release local input locks on cancellation or callback failure.
- Reuse a single input page for large Zstd Files and Blobs decoded by WebAssembly when BYOB is available.
- Reduce detail memory by retaining process output only for possible process owners. File search and command export skip output bodies and tool previews after extracting the evidence they need.
- Read large Zstd Files and Blobs in independent 1 MiB pages on Node when the stream supports BYOB. Overlap reading with native decoding and check the physical length before committing the import.
- Keep the tool search state in a separate allocation so other directory searches no longer reserve space for its pattern matcher.
- Speed up repeated timeline queries by parsing step timestamps on insertion and grouping adjacent steps before updating project and daily totals. Existing snapshots and public types are unchanged.

### Accuracy and evidence

- Preserve file operands after `cat -n` and keep shell redirection targets out of the file audit. Preserve quoted and escaped characters and literal argv.
- Recognize file operands of nl and count shell reads only when the command has an identifiable file path. Preserve separate evidence for repeated reads.
- Retire collected process handles, distinguish later reuse from ambiguous ownership and keep conflicting exits unknown. Verify continuation targets, exit codes and read evidence against independent raw records.
- Read protocol turn timestamps and aliases, distinguish Code Mode outcomes from shell results and report recorded command outcomes in the optional inventory.
- Expose pricingConflict in detail usage and flag cumulative totals below observed steps. Reconcile directory counters per file and verify pricing coverage independently.
- Keep unknown step projects selectable in mixed files while counting storage once under the primary project.
- Match printed JSON to the script that produced it. Command stdout alone cannot supply a process handle or exit code.
- Keep separate process identities when calls reuse an ID. Reject ambiguous results, ignore command bodies after output delimiters and keep late terminal events scoped to their original turn.
- Diagnose conflicting response IDs, clear turn-specific defaults on a turn change and reject unsupported pricing splits. Rebuild previous timeline snapshots to pick up the optional pricingConflict flag.
- Include out-of-order steps and turns in date filtering, compare zoned timestamps by instant and preserve recorded zero durations across detail and analytics.
- Check inherited usage and parent identity during compaction. Verify retained attachments against the exported file, including untouched rows.

### SDK features and integration

- Add a WASM-free analytics entry, optional usage pricing, structured compaction hints and one-pass timeline identity.
- Provide conversation paging, file and trace search, command export, normalized patches and interactive archive checks through public APIs.
- Keep timeline steps in Rust during activity analysis and reuse detail performance totals. Move compaction hints, usage groups, nested shell recognition and recovery into the Rust core.
- Stream compressed trace searches through one reader and derive collection message indexes from the same validated fields as search. Deploy the matching JavaScript and WASM together.
- Build timeline events directly from validated Rust fields, retain committed pages across appends and roll back provisional evidence. Read command arguments for file evidence in Rust.
- Move static exec expansion, lexical bindings, stored helpers and process alias detection into Rust. Acorn supplies syntax for scripts outside the literal subset. Keep custom decoding policies and UTF-16 ranges.
- Project selected detail rows, interpret tool output, link trace events and assemble file evidence in Rust. Read bodies directly on the timeline instance, join split rows in Rust and return linked objects in pages.
- Select shell dialects, resolve nested command context, generate labels and recover incomplete scripts in Rust. Keep Tree-sitter language loading optional.
- Scan and rewrite archive records in Rust using original numeric tokens and stable attachment indices. End bounded previews on complete Unicode characters. Share a Rust split-record reader across detail, compaction and trace search.
- Run conversation paging, trace field projection and directory matching in Rust. Preserve independent cancellation and the existing optional search budget. Conversation pages load the bundled WASM on first iteration. Use fast UTF-8 validation and skip Unicode case conversion for tool output when only ASCII letters change.
- Parse zoned timestamps and apply printed process evidence in Rust. Pass only unresolved event and step fields back to the host. Older custom timeline readers still own input, usage and queries. Their event and step pages use the bundled WASM for current activity rules.
- Restore flat timeline snapshots in Rust, share repeated labels within each file and validate calendar ranges in the index. Keep local date and custom project callbacks in the host.
- Feed reconciled usage steps directly to the detail graph, including response-only evidence. Emit token samples, requests, UTC timings and diagnostics from Rust.
- Read overlapping compressed inspection ranges once and restore every referenced occurrence, including repeated ranges split across chunks.
- Check archive ranges and conflicts, build manifests and compare retained evidence across pages in Rust. Preserve numeric tokens in the edit preview. Cancelled exports leave the previous edit map intact.
- Generate shared TypeScript declarations directly from Rust models at build time. Add public contract comparisons and reproducible production source counts.
- Reconcile usage and pricing by page in Rust. Keep token counts but leave grouped steps unpriced when recorded totals are missing or lower than the known steps.
- Keep decoded calls and process IDs on the reader instance. Share script coverage with the timeline and return only stored helper inputs needed for detail inspection.
- Add a workspace-only native Rust adapter for bounded JSONL, Gzip and Zstd streams with progress, cancellation, summaries and timeline evidence. Share the same event log as the browser reader.
- The native `scripts` feature supports complex exec evidence using Oxc and the shared static interpreter. Expose a native paged detail reader with source references, resolved helper arguments and file evidence. The optional native `shell` feature uses pinned Tree-sitter grammars. Both runtimes use the same Rust batch planner, file evidence and diagnostics.
- Recover commands added to a table before enumeration and commands built with flatMap, string edits and captured variables. Keep earlier tool inputs stable and avoid manufacturing commands from unknown runtime text.
- Match explicit process and cell identifiers consistently across tool arguments and static helpers. Reject unsafe numeric IDs and ambiguous aliases. Track saved session references only when a single awaited command can be identified. Clear implicit ownership after failure, exit or turn interruption.
- Reject incomplete activity modules at initialization and compare the Node and Chrome Worker results even with one SDK build.
- Add opt-in local reconciliation and move synthetic parser regressions to the SDK. Independently check decoded byte ranges, usage pairing, direct tool calls and source references.
- Preserve each script's own previews, trace parents and stored inputs when a log repeats a call ID. Count partial and opaque scripts recovered by the detail reader. Native trace pages identify restored inputs by key.
- Report source read failures without exposing provider messages. Validate referenced byte ranges, compare retained tool calls in bounded pages and keep inspection previews on Unicode boundaries. Allow one trace query to stop waiting for a shared index independently.
- Build compact timeline snapshots from reconciled Rust steps and activity, including native `into_snapshot`. Rank by reconciled token totals and return ordered collection IDs in one sort per order on supported builds.
- Align project fallback and custom process identity handling. Generate shared command outcomes, coverage defaults and archive policies for the standalone analytics entry.
- Return file paths and command lists without building the complete JS detail graph. Aggregate multi-record trace previews in Rust with shared Unicode and attachment limits.
- Stream large image edits through Rust while preserving untouched source ranges. Count duplicate decisions once and reject invalid retained attachment indices before applying edits.

## 0.2.0 · 2026-12-18

- Add `timeline.importFiles` for independent File and Blob imports with one optional helper Worker, per-file errors and a single resident index. Deploy `timeline-batch.js` and `timeline-worker.js` with the SDK. Existing `timeline.import` remains sequential.
- Resolve bounded, per-input `store` / `load` helper functions by static analysis. Preserve the invocation's byte range and resolved input when inspecting nested tools. No logged JavaScript runs.
- Preserve namespaced cell IDs, link script waits separately from shell sessions and correlate printed process identifiers with shared batches. Keep ambiguous child outcomes unknown.
- Report `partialExecs` separately when a stored helper identifies a tool but leaves dynamic arguments unknown. Refresh cached coverage reports for the new field.
- Reduce repeated scans of long tool outputs and overlap Node.js Zstd decoding with WASM processing.
- Rebuild cached analysis from the original input. Deploy the matching WASM and JavaScript assets together, including `tool-handles.js`.

## 0.1.1 · 2026-12-18

- Add `npm run build:static` and a standalone deployment script to generate Brotli 11 copies of JS and WASM. The npm package contains the script and the original assets only.
- Reduce the core WASM size by compressing relocations and tuning LLVM inlining. Keep the original optimization settings for Zstandard and image processing.

## 0.1.0 · 2026-12-17

Initial public release of `@winrisef/codex-session` for Node.js and desktop module Workers. The package includes TypeScript declarations and prebuilt WASM.

- Keep turns with an unknown model in overall response statistics only when no model filter is active. Rebuild cached timeline files from source to apply the correction.
- Use the same tool timing evidence for timelines and detailed audits. Ignore unrelated metadata and retain explicit zero durations.
- Check the source fingerprint before editing a scanned file. Rescan older compaction caches once. Preserve numeric literals during JSONL edits and duplicate detection. Deploy the matching JS and WASM files together.
- Reject short or overlong Blob streams with `INPUT_READ` before replacing existing session statistics. Validate physical input length independently of decoded size and storage overrides.
- Process trajectory rows in binary pages and reuse the detail reader for the tool graph. Stage one-shot events and tool facts in Rust while preserving append-only replay.
- Reuse BYOB buffers for large uncompressed Blobs, validate long media ranges during compaction scans and reuse successful short shell analyses within one import. Update hosted JS and WASM assets together.
- Add an optional `/images` entry for static image signatures and pixel-verified lossless WebP copies. Keep CSAR1 byte-exact.
- Transfer search and compaction headers in binary, page large timeline commands and release temporary detail data earlier.
- Filter resident search candidates with a budgeted trigram index. Pass `strategy: 'linear'` for sequential matching.
- Update the portable SHA-256 implementation and load three compressed Shell grammar files on demand. Self-hosted copies must include the new `.wasm.gz` files.
- Count large inline history images from byte ranges during compaction scans. Keep raw bytes for preview and export. Check the installed root and audit APIs in a Node-only TypeScript project.
- Share one Rust scan between detail headers and timeline events. Consume search and compaction rows directly from input pages and avoid reserializing whole media strings for history size estimates.
- Store resident search data per field. Raise the default logical search budget from 64 to 96 MiB. Explicit limits still apply.
- Use incremental Node SHA-256 for media and archives by default. Pass `{hash: 'wasm'}` for the portable path. Both paths skip unused decoded image digests during packing.
- Add single-session activity and performance, timeline cacheRate and outputPerStep, and a disposable createTraceIndex for repeated detail searches.
- Compute primary project attribution, request message counts, shell tokenization, patch grouping, image reuse, CSAR1 plans and compaction presets in Rust. Preserve the existing archive byte layout.
- Move tool and process joins, message ordering, command classification, read evidence, cost calculations and compaction checks into Rust. Keep audit state separate from resident queries.
- Compile pinned Bash, PowerShell and Batch lexers as smaller functions. Check syntax tree shapes and source ranges against upstream binaries.
- Add the optional `/audit` entry for streaming detail, source inspection, tool and message relationships, shell commands, patch counts, caller-supplied prices and JSONL compaction checks.
- Expand bounded local functions and loops in nested tool calls. Report top-five and top-ten byte totals and support seven storage ranking orders.
- Import streams directly into the timeline and query storage statistics and rankings with the same date, project and model filters.
- Parse direct nested tool call sites with bundled Acorn, with an opt-out and an overridable decoder.
- Locate visible messages, explicit reads and successful patch changes with inspectTrace. Cancel blocked media reads and invalidate stale provisional tail totals.
- Correlate turns and tool execution windows, restore cached timeline facts, follow append-only sources and query daily and project groups.
- Read selected JSONL bodies lazily. Audit embedded images and verify byte-exact single or multi-file CSAR1 archives.
- Stream plain, Zstd or gzip Codex JSONL through Rust and WASM. Inspect byte ranges across chunk boundaries and recover after invalid lines.
- Inspect record counts, decoded byte distributions and explicit terminal timing samples separately or alongside summaries in one pass.
- Reconcile response and legacy token samples, report inherited usage and expose the unallocated balance.
- Batch independent summaries, follow one append-only stream or keep multiple summaries in one WASM instance for repeated queries.
- Filter by working directory, model and file size. Page through model steps and storage rankings.
- Use the browser example to check local imports, filtering, cancellation and recovery after failed imports.
- Added optional `meta.turnModelIndices`, `diagnostics.warningCount` and sample `severity` for compatibility with existing dashboards. Earlier custom WASM binaries may omit them.

For self-hosted upgrades, replace the complete JS and WASM set together. Older copies without `database_v1` cannot serve resident queries. See the [roadmap](ROADMAP.md) for outstanding work.
