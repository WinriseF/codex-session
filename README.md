# Codex Session

[简体中文](README.zh-CN.md) · [API](docs/api.md) · [Goals](GOALS.md) · [Architecture](docs/architecture.md) · [Roadmap](ROADMAP.md)

A local Rust and WebAssembly SDK for inspecting Codex rollout JSONL in Node.js or a desktop browser Worker. Find a record by its original byte range, reconcile overlapping token counters, and skip large screenshot strings without building an object for each image.

**Local alpha.** The npm package is private and unpublished. This independent project is unaffiliated with OpenAI. The current engine reads uncompressed UTF-8 JSONL supplied by the caller. It never discovers sessions, follows paths in a log or executes recorded commands.

## Try it from a checkout

Use rustup, Node.js 24 and npm 11. The Rust toolchain file declares the Wasm target. No binding generator is required.

```sh
npm ci
npm test
cargo run --locked --quiet --example summary < tests/fixtures/usage.jsonl
```

Use the top-level `summarizeMany(files)` async iterator for multiple inputs. Results arrive in completion order with an input index. Set `concurrency: 1` for serial processing. See the [batch example](docs/api.md).

For repeated queries, keep a [`createSessionDatabase()` instance](docs/api.md#常驻多会话查询) in a Worker. Import each source once, filter token and storage metrics by model, working directory or size, and page through rankings and steps. Reimport after clearing the database, terminating the Worker or reloading the page.

When the host can guarantee an unchanged prefix, call `createSessionTail()` once per active session and pass only new bytes to `tail.append(offset, suffix)`. Dispose and rebuild on replacement or truncation. See `examples/refresh.mjs` in the checkout for host-side reuse of versioned historical summaries.

The default WASM build uses SIMD128. For a runtime without SIMD128, use `CODEX_SESSION_SIMD=0 npm run build` to produce a scalar binary with the same interface.

After building, run this from the repository root as a Node ES module. The package name resolves to the local build.

```js
import { createReadStream } from 'node:fs'
import { createEngine } from '@winrisef/codex-session'

const engine = await createEngine()
try {
  const summary = await engine.summarize(createReadStream('tests/fixtures/usage.jsonl'))
  console.log(summary.tokenUsage.steps.length, summary.tokenUsage.total?.total) // 1 150
} finally {
  engine.dispose()
}
```

For a browser, import the same entry in a module Worker and pass a File or Blob. When self-hosting, keep the JavaScript modules in `dist/` together, including `wasm.js` and `database.js`. Serve `session.wasm` beside them or pass a custom URL, bytes or compiled module to `createEngine({ wasm })`. To work offline, supply the module or bytes locally.

## Inspect records on demand

```js
// Inside a Worker, given a fresh engine and a File selected by the caller.
for await (const { records } of engine.scan(file)) {
  const hit = records.find(row => row.type === 'token_usage_record')
  if (hit) {
    const raw = await file.slice(hit.byteStart, hit.byteEnd).text()
    console.log(hit.line, raw.length)
    break
  }
}
```

Scanning and summarizing each consume one input stream. Summaries keep model steps in memory up to the [documented limits](docs/api.md). Tool timing, search, media deduplication and archive writing are future work.

See [validation results](docs/validation.md), [migration notes](docs/migration.md) and [contributing](CONTRIBUTING.md). Use synthetic examples for bug reports. Never attach a personal rollout.
