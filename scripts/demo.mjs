import { readFileSync } from 'node:fs'
import { serveSdk } from './serve-sdk.mjs'

const { origin } = await serveSdk(
  'dist',
  readFileSync('examples/worker/worker.js'),
  readFileSync('examples/worker/index.html')
)
console.log('Open', origin, 'in a desktop browser. Press Ctrl+C to stop.')
