// Adapted from the MIT reference. See vendor/README.md.
export type CodexRecord = { type: string; timestamp?: string; payload?: unknown; [key: string]: unknown }

export type ScanImages = Map<string, { type: string; start: number; bytes: number }>
