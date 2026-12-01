'use strict'

const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { pathToFileURL } = require('node:url')

async function main (fixture) {
  const bundle = path.join(fixture, 'candidate.mjs')
  const source = await fs.readFile(bundle, 'utf8')
  assert.match(source, /\bimport\s+[\w$]+\s+from\s*["']@parcel\/watcher["']/, 'expected default import from @parcel/watcher')
  // Replace only the IPC bootstrap so the test can call the real watcher service.
  const bootstrap = /\bvar ([\w$]+);[\w$]+\(process\)\?\1=new [\w$]+:\1=new [\w$]+\("watcher"\);var ([\w$]+)=new ([\w$]+);\1\.registerChannel\("watcher",[\w$]+\.fromService\(\2,new [\w$]+\)\);/
  assert.match(source, bootstrap, 'unsupported VS Code watcher service bootstrap')
  await fs.writeFile(bundle, source.replace(bootstrap, 'export const watcher = new $3;'))
  const { watcher } = await import(pathToFileURL(bundle).href)
  const parcel = require(path.join(fixture, 'node_modules/@parcel/watcher'))
  assert((await fs.readFile('/proc/self/maps', 'utf8')).includes('/rust_file_watcher.node'), 'Rust addon did not load')
  const calls = { subscribe: 0, unsubscribe: 0, writeSnapshot: 0, getEventsSince: 0 }
  for (const method of ['subscribe', 'writeSnapshot', 'getEventsSince']) {
    const original = parcel[method]
    assert.equal(typeof original, 'function', `missing Parcel API ${method}`)
    parcel[method] = async (...args) => {
      assert.equal(args[2]?.backend, 'inotify', `unexpected backend for ${method}`)
      const result = await original(...args)
      calls[method]++
      if (method !== 'subscribe') return result
      return {
        unsubscribe: async () => {
          await result.unsubscribe()
          calls.unsubscribe++
        }
      }
    }
  }
  const root = path.join(fixture, 'watched')
  await fs.mkdir(root)
  const events = []
  const errors = []
  const changes = watcher.onDidChangeFile(batch => events.push(...batch))
  const failures = watcher.onDidError(error => errors.push(error.message || String(error)))
  async function waitFor (stage, predicate) {
    for (let i = 0; i < 125; i++) {
      assert.equal(errors.length, 0, `${stage}: ${errors.join('; ')}`)
      if (predicate()) return
      await delay(20)
    }
    throw new Error(`${stage}: expected watcher result did not arrive`)
  }
  async function change (name, text, type) {
    const file = path.join(root, name)
    if (text === null) await fs.unlink(file)
    else await fs.writeFile(file, text)
    await waitFor(`event delivery for ${name} (type ${type})`, () => events.some(event => event.type === type && event.resource?.fsPath === file))
    events.length = 0
  }
  const request = { path: root, recursive: true, excludes: [] }
  try {
    await watcher.watch([request])
    await waitFor('subscription startup', () => calls.subscribe === 1)
    await change('live.txt', 'one', 1)
    await change('live.txt', 'two', 0)
    await change('live.txt', null, 2)
    await watcher.watch([])
    await waitFor('subscription disposal', () => calls.unsubscribe === 1)
    await watcher.watch([{ ...request, pollingInterval: 100 }])
    await waitFor('initial polling snapshot', () => calls.writeSnapshot > 0)
    await change('polling.txt', 'snapshot event', 1)
    assert(calls.getEventsSince > 0, 'snapshot query was not exercised')
    await watcher.watch([])
    await watcher.stop()
    assert.equal(errors.length, 0, errors.join('; '))
  } finally {
    changes.dispose()
    failures.dispose()
    watcher.dispose()
  }
}

main(process.argv[2]).then(() => process.exit(0), error => {
  console.error(error.message)
  process.exit(1)
})
