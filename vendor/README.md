# Source provenance

The execution decoder and optional audit adapters adapt the MIT-licensed Codex Session modules in [WinriseF/2025-blog-public](https://github.com/WinriseF/2025-blog-public/tree/6e4cc131498edea36d2181e00b0c95b8969329ea/src/lib/codex-session), revision `6e4cc131498edea36d2181e00b0c95b8969329ea`. See blog.LICENSE for the upstream copyright and permission notice, also shipped in THIRD_PARTY_NOTICES.txt. Only source modules and synthetic regression cases may be adapted. No source checkout is needed at build or runtime.

The analytics, collection search, streaming conversation and record readers, and their regression cases also adapt MIT-licensed modules from the [Codex Session tool](https://github.com/WinriseF/2025-blog-public/tree/abfb3306c4fe3b1191ae19de10bf9d2a390b09ad/src/lib/codex-session) at revision `abfb3306c4fe3b1191ae19de10bf9d2a390b09ad`, under the same notice.

The record inspection helpers also adapt [archive/records.ts](https://github.com/WinriseF/2025-blog-public/blob/6e4cc131498edea36d2181e00b0c95b8969329ea/src/app/toolbox/codex-session/archive/records.ts) at the same revision.

The optional audit entry bundles the MIT-licensed web-tree-sitter 0.26.12 runtime. We compile the generated C sources from tree-sitter-bash 0.25.1, tree-sitter-batch 0.11.1 and tree-sitter-pwsh 0.38.1 in a private build directory. scripts/build-grammars.mjs partitions the generated lexical state switch into smaller functions to reduce optimizing compiler memory. scripts/check-grammars.mjs compares the resulting syntax trees against the original binaries. The package lock pins each source and scripts/notices.mjs copies the license notices.
