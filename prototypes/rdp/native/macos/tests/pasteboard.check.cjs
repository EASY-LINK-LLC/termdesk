'use strict'
// The real system clipboard is never read or changed by these checks.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { mkdtempSync, writeFileSync, mkdirSync, symlinkSync, rmSync, realpathSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { randomUUID } = require('node:crypto')

const supported = process.platform === 'darwin'
const bridge = supported ? require('../out/pasteboard.node') : null
function fixture() {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'termdesk-pasteboard-fixture-')))
  const file = join(directory, '中文 file.txt'), folder = join(directory, 'folder')
  writeFileSync(file, 'synthetic fixture, no user data')
  mkdirSync(folder)
  return { directory, file, folder, board: 'termdesk-rdp-test-' + randomUUID(), close() { bridge.writeFiles([], this.board); rmSync(directory, { recursive: true, force: true }) } }
}

test('native file URLs preserve Unicode, spaces and directories without touching the general pasteboard', { skip: !supported }, () => {
  const item = fixture()
  try {
    const before = bridge.readChangeCount(item.board)
    const after = bridge.writeFiles([item.file, item.folder, item.file], item.board)
    assert.ok(after > before)
    assert.equal(bridge.readChangeCount(item.board), after)
    assert.deepEqual(bridge.readFiles(item.board), [item.file, item.folder])
    bridge.writeFiles([], item.board)
    assert.deepEqual(bridge.readFiles(item.board), [])
  } finally { item.close() }
})

test('invalid paths and symbolic links are rejected before changing the isolated pasteboard', { skip: !supported }, () => {
  const item = fixture()
  try {
    const link = join(item.directory, 'link')
    symlinkSync(item.file, link)
    bridge.writeFiles([item.file], item.board)
    const count = bridge.readChangeCount(item.board)
    for (const paths of [[link], ['relative.txt'], [join(item.directory, 'missing')], [item.file + '\0'], [123], new Array(201).fill(item.file)]) {
      assert.throws(() => bridge.writeFiles(paths, item.board))
      assert.equal(bridge.readChangeCount(item.board), count)
      assert.deepEqual(bridge.readFiles(item.board), [item.file])
    }
  } finally { item.close() }
})

test('test board selection cannot access arbitrary named pasteboards', { skip: !supported }, () => {
  for (const name of ['general', '', 'termdesk-rdp-test-bad.name', 'termdesk-rdp-test-\ninvalid', 'x'.repeat(129)]) {
    assert.throws(() => bridge.readFiles(name))
    assert.throws(() => bridge.readChangeCount(name))
    assert.throws(() => bridge.writeFiles([], name))
  }
})
