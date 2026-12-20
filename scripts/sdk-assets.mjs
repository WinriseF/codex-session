// Explicit runtime files for the loopback verifier. Every first-party
// TypeScript module must also have a declaration in the npm tarball.
const auditModules = [
  'analytics',
  'grouping',
  'metrics',
  'collection',
  'usage',
  'conversation',
  'collection-search',
  'source-reader',
  'archive/editor',
  'archive/events',
  'api-cost',
  'command-semantics',
  'core',
  'index',
  'jsonl-reader',
  'parser',
  'patch-analysis',
  'projection',
  'record-utils',
  'session-compression',
  'shell-analysis',
  'trajectory-reader',
  'types',
  ...['export', 'gzip', 'records', 'rules', 'scan', 'transform', 'validation'].map(
    (name) => 'archive/' + name
  )
]

const modules = [
  'archive',
  'compression',
  'database',
  'exec',
  'images',
  'index',
  'input',
  'timeline',
  'timeline-batch',
  'timeline-worker',
  'types',
  'wasm',
  ...auditModules.map((name) => 'audit/' + name)
]

export const runtimeFiles = [
  ...modules.map((name) => name + '.js'),
  'acorn.js',
  'images.wasm',
  'session.wasm',
  'zstd.wasm',
  'audit/policy.js',
  'audit/runtime.js',
  'audit/web-tree-sitter.wasm',
  'audit/tree-sitter-bash.wasm.gz',
  'audit/tree-sitter-pwsh.wasm.gz',
  'audit/tree-sitter-batch.wasm.gz'
]

export const distFiles = [...runtimeFiles, 'contracts.d.ts', ...modules.map((name) => name + '.d.ts')].map(
  (file) => 'dist/' + file
)
