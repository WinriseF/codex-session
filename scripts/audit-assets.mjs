// Explicit list shared by the offline package verifier and loopback fixture server.
const modules = [
  'activity-analysis',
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
  'adapt',
  'api-cost',
  'command-semantics',
  'core',
  'file-evidence',
  'images',
  'index',
  'jsonl-reader',
  'parser',
  'patch-analysis',
  'process-tracker',
  'projection',
  'record-utils',
  'session-compression',
  'shell-analysis',
  'stream',
  'tool-record',
  'trajectory-reader',
  'trajectory',
  'types',
  ...['export', 'gzip', 'preview', 'records', 'rules', 'scan', 'transform', 'validation'].map(
    (name) => 'archive/' + name
  )
]
export const auditAssets = [
  ...modules.map((name) => name + '.js'),
  'archive/catalog.js',
  'runtime.js',
  'web-tree-sitter.wasm',
  'tree-sitter-bash.wasm.gz',
  'tree-sitter-pwsh.wasm.gz',
  'tree-sitter-batch.wasm.gz'
].map((name) => 'audit/' + name)
export const auditPackage = new Set(
  [...auditAssets, ...modules.map((name) => 'audit/' + name + '.d.ts')].map((file) => 'dist/' + file)
)
