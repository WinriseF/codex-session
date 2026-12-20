import { runtimeFiles } from './sdk-assets.mjs'
import { existsSync, readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { join } from 'node:path'

// Only expose the test harness and known build outputs on loopback.
export async function serveSdk(root, worker, html) {
  const routes = new Map([
    ['/', ['text/html', html ?? '<!doctype html><title>Local SDK check</title>']],
    ['/worker.js', ['text/javascript', worker]]
  ])
  for (const file of [
    ...runtimeFiles,
    // A comparison build may predate the native detail journal.
    ...[
      'adapt',
      'activity-analysis',
      'file-evidence',
      'process-tracker',
      'archive/preview',
      'tool-record',
      'stream',
      'trajectory'
    ]
      .map((name) => 'audit/' + name + '.js')
      .filter((file) => existsSync(join(root, file))),
    ...(existsSync(join(root, 'tool-handles.js')) ? ['tool-handles.js'] : [])
  ]) {
    routes.set('/sdk/' + file, [
      file.endsWith('.gz')
        ? 'application/gzip'
        : file.endsWith('.wasm')
          ? 'application/wasm'
          : 'text/javascript',
      readFileSync(join(root, file))
    ])
  }
  routes.set('/custom.wasm', routes.get('/sdk/session.wasm'))
  const server = createServer((req, res) => {
    const entry = routes.get(req.url)
    if (!entry) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': entry[0] }).end(entry[1])
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  return { server, origin }
}
