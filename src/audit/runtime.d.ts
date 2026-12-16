export { Parser, Language, type Node } from 'web-tree-sitter'
declare global {
  interface EmscriptenModule {
    locateFile: (file: string, prefix: string) => string
  }
}
