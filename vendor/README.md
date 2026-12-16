# Source provenance

The execution decoder and optional audit adapters adapt the MIT-licensed Codex Session modules in [WinriseF/2025-blog-public](https://github.com/WinriseF/2025-blog-public/tree/6e4cc131498edea36d2181e00b0c95b8969329ea/src/lib/codex-session), revision `6e4cc131498edea36d2181e00b0c95b8969329ea`. See blog.LICENSE for the upstream copyright and permission notice, also shipped in THIRD_PARTY_NOTICES.txt. Only source modules and synthetic regression cases may be adapted. No source checkout is needed at build or runtime.

The record inspection helpers also adapt [archive/records.ts](https://github.com/WinriseF/2025-blog-public/blob/6e4cc131498edea36d2181e00b0c95b8969329ea/src/app/toolbox/codex-session/archive/records.ts) at the same revision.

The optional audit entry bundles MIT-licensed npm assets from web-tree-sitter 0.26.12, tree-sitter-bash 0.25.1 and tree-sitter-batch 0.11.1. For tree-sitter-pwsh 0.38.1 we compile the package's generated C sources for size in a private build directory. See scripts/build-powershell.mjs for the optimization change. The package lock pins each source and scripts/notices.mjs copies the license notices.
