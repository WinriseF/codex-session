// Adapted from the MIT reference. See vendor/README.md.
import type { SourceRef } from './types.js'
export type CodexRecord = { type: string; timestamp?: string; payload?: unknown; [key: string]: unknown }

export type ScanImages = Map<string, { type: string; start: number; bytes: number }>

export type RecordEnvelope = {
  history?: [number, number]
  lineEnd?: number
  sequence: number
  sourceRef: SourceRef
  parseError?: string
}
