# Codex Session

[简体中文](README.zh-CN.md) · [Goals](GOALS.md) · [Architecture](docs/architecture.md) · [API design](docs/api.md) · [Roadmap](ROADMAP.md)

Codex Session is a proposed Rust and WebAssembly SDK for reading Codex rollout logs locally in a browser, a Web Worker or Node.js. The first use case is a developer building a session viewer who needs to know **what happened, what it cost in tokens and where the evidence is in the original file**.

**Status — design and migration planning.** The proposed npm name is `@winrisef/codex-session`. This repository contains documentation only. There is no installable SDK, published release from this repository or performance claim yet. This is an independent project, unaffiliated with OpenAI.

## Why this library

A single JSONL record can carry an entire context checkpoint, including screenshots from earlier turns. A dashboard may only need six token counters. A naïve reader can allocate the largest checkpoint just to discard it.

The planned reader takes byte chunks, validates the JSON structure, skips unused payloads and returns small summaries. A viewer can follow a source reference back to the exact bytes. An auditor can distinguish recorded facts from estimates, ambiguous matches and incomplete histories.

| If you are building… | First useful result |
| --- | --- |
| A local session browser | Metadata, models, time range, sizes and diagnostics without image bodies |
| A usage report | Reconciled model steps, cumulative totals and any unattributed difference |
| An execution inspector | Linked calls and outputs, timing coverage and evidence references |
| A storage manager | Later, a breakdown of unique media, repeated occurrences and checkpoint overhead |

## First milestone

Read an uncompressed UTF-8 rollout incrementally. Emit line numbers, byte ranges and diagnostics. Reproduce the reference reader's results on synthetic fixtures, including malformed lines and an image field split across input chunks. The [acceptance plan](docs/validation.md) defines the checks.

The first consumer is the Codex Session tool in [2025-blog-public](https://github.com/WinriseF/2025-blog-public). Its interface, filesystem permissions and pricing configuration stay in the application. The SDK will have no dependency on that repository.

## Working on the project

- [Migration map](docs/migration.md) links the existing behavior to work in this repository.
- [Roadmap](ROADMAP.md) separates the first release from storage and archive extensions.
- [Contributing](CONTRIBUTING.md) describes synthetic fixtures, privacy and release checks.

Please keep personal rollouts, screenshots, credentials and machine-specific paths out of issues and commits. A small synthetic example and expected counters are enough for a parsing report.
