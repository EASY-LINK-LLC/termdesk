'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { createFileDragController } = require('../file-drag.cjs')

async function fixture(run) {
  const root = await fs.realpath(await fs.mkdtemp(join(tmpdir(), 'rdp-drag-test-')))
  const source = join(root, 'source'), destination = join(root, 'destination')
  await fs.mkdir(source); await fs.mkdir(destination)
  let callback, item, token, complete
  const completed = new Promise(resolve => { complete = resolve })
  const failures = []
  const bridge = {
    startDrag(_handle, items, value, listener) { item = items[0]; token = value; callback = listener },
    complete(id, error) { complete({ id, error }) }, cancel() {}
  }
  const session = { id: 'fixture-session' }
  const control = createFileDragController({ bridge, handle: () => Buffer.alloc(8), materialize: async () => [join(source, '中文.txt')], notify: (_session, error) => failures.push(error) })
  try { await run({ root, source, destination, control, session, completed, failures, write(path) { callback({ type: 'write', token, itemId: item.id, destination: path }) }, end() { callback({ type: 'end', token, cancelled: false }) } }) }
  finally { control.dispose(); await fs.rm(root, { recursive: true, force: true }) }
}

test('native file promises copy the validated snapshot only after an OS destination is supplied', async () => {
  await fixture(async value => {
    await fs.writeFile(join(value.source, '中文.txt'), 'fixture 中文 😀')
    value.control.start(value.session, [{ name: '中文.txt', directory: false }])
    assert.deepEqual(await fs.readdir(value.destination), [])
    value.write(join(value.destination, '中文.txt')); value.end()
    const result = await value.completed
    assert.equal(result.error, undefined)
    assert.equal(await fs.readFile(join(value.destination, '中文.txt'), 'utf8'), 'fixture 中文 😀')
    assert.deepEqual(value.failures, [])
  })
})

test('a file promise never overwrites an existing destination', async () => {
  await fixture(async value => {
    await fs.writeFile(join(value.source, '中文.txt'), 'new')
    await fs.writeFile(join(value.destination, '中文.txt'), 'keep')
    value.control.start(value.session, [{ name: '中文.txt', directory: false }])
    value.write(join(value.destination, '中文.txt')); value.end()
    assert.ok((await value.completed).error)
    assert.equal(await fs.readFile(join(value.destination, '中文.txt'), 'utf8'), 'keep')
  })
})

test('wrong promised names and session cancellation cannot create arbitrary files', async () => {
  await fixture(async value => {
    await fs.writeFile(join(value.source, '中文.txt'), 'fixture')
    value.control.start(value.session, [{ name: '中文.txt', directory: false }])
    value.write(join(value.destination, 'different.txt')); value.end()
    assert.ok((await value.completed).error)
    assert.deepEqual(await fs.readdir(value.destination), [])
  })
  await fixture(async value => {
    await fs.writeFile(join(value.source, '中文.txt'), 'fixture')
    value.control.start(value.session, [{ name: '中文.txt', directory: false }])
    value.control.cancelSession(value.session.id)
    value.write(join(value.destination, '中文.txt'))
    assert.ok((await value.completed).error)
    assert.deepEqual(await fs.readdir(value.destination), [])
  })
})
