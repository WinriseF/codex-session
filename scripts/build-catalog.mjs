// Ship the Rust rule catalog as data for clients which never instantiate WASM.
import { writeFileSync } from 'node:fs'
import { smallCommand } from '../dist/audit/core.js'

const catalog = smallCommand('catalog')
writeFileSync('dist/audit/archive/catalog.js', 'export const catalog = ' + JSON.stringify(catalog) + '\n')
