// Private module worker. Register before the first asynchronous initialization.
import { timelineReader } from './timeline.js'
import type { Job, Response } from './timeline-batch.js'
import { SessionError } from './types.js'

type Init = { wasm: WebAssembly.Module; decodeExec: boolean }
let timeline: Awaited<ReturnType<typeof timelineReader>>
let send: (data: Response) => void
async function receive(job: Job | Init) {
  try {
    if ('wasm' in job) {
      timeline = await timelineReader({ wasm: job.wasm, decodeExec: job.decodeExec ? undefined : false })
      send('ready')
      return
    }
    const page = await timeline.readFile(job.input, {
      ...job.options,
      sourceId: job.id,
      onProgress: job.progress ? (bytes) => send({ bytes }) : undefined
    })
    send(page)
  } catch (error) {
    send({ error: error instanceof SessionError ? error.code : 'INPUT_READ' })
  }
}

if (typeof self !== 'undefined') {
  send = (data) => self.postMessage(data)
  self.onmessage = ({ data }) => void receive(data)
} else {
  const name = 'node:worker_threads'
  const { parentPort }: typeof import('node:worker_threads') = await import(name)
  if (parentPort) {
    send = (data) => parentPort.postMessage(data)
    parentPort.on('message', receive)
  }
}
