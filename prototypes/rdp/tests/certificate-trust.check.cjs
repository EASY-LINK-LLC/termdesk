'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { createCertificateTrustStore } = require('../certificate-trust.cjs')

const pin = 'a1'.repeat(32), otherPin = 'b2'.repeat(32)
const colonPin = pin.match(/../g).join(':').toUpperCase()
async function fixture(run) {
  const root = await fs.mkdtemp(join(tmpdir(), 'rdp-certificate-trust-test-'))
  const file = join(root, 'persistent', 'certificates-v1.json'), store = createCertificateTrustStore(file)
  try { await run({ root, file, store }) }
  finally { await fs.rm(root, { recursive: true, force: true }) }
}

test('checking an unknown certificate creates no persistent state; approval survives a new store instance', async () => {
  await fixture(async ({ file, store }) => {
    assert.equal(await store.check('rdp.example.invalid', 3389, colonPin), 'new')
    await assert.rejects(fs.stat(file), { code: 'ENOENT' })
    await store.approve('rdp.example.invalid', 3389, colonPin)
    assert.equal(await store.check('rdp.example.invalid', 3389, pin), 'trusted')
    assert.equal(await createCertificateTrustStore(file).check('rdp.example.invalid', 3389, pin), 'trusted')
    const data = JSON.parse(await fs.readFile(file, 'utf8'))
    assert.deepEqual(data, { version: 1, entries: [{ host: 'rdp.example.invalid', port: 3389, fingerprint: pin }] })
    if (process.platform !== 'win32') {
      assert.equal((await fs.stat(file)).mode & 0o777, 0o600)
      assert.equal((await fs.stat(join(file, '..'))).mode & 0o777, 0o700)
    }
  })
})

test('trust is pinned to the host and port; checking a changed certificate never changes the saved pin', async () => {
  await fixture(async ({ file, store }) => {
    await store.approve('rdp.example.invalid', 3389, pin)
    const before = await fs.readFile(file)
    assert.equal(await store.check('rdp.example.invalid', 3389, otherPin), 'changed')
    assert.equal(await store.check('rdp.example.invalid', 3390, pin), 'new')
    assert.equal(await store.check('other.example.invalid', 3389, pin), 'new')
    assert.deepEqual(await fs.readFile(file), before)
    assert.equal(await store.check('rdp.example.invalid', 3389, pin), 'trusted')
    await store.approve('rdp.example.invalid', 3389, otherPin)
    assert.equal(await store.check('rdp.example.invalid', 3389, pin), 'changed')
    assert.equal(await store.check('rdp.example.invalid', 3389, otherPin), 'trusted')
  })
})

test('equivalent DNS, IDNA and IPv6 endpoint spellings share the same pin without trusting another endpoint', async () => {
  await fixture(async ({ store }) => {
    await store.approve('RDP.Example.Invalid.', 3389, colonPin)
    assert.equal(await store.check('rdp.example.invalid', 3389, pin), 'trusted')
    await store.approve('例子.测试', 3389, pin)
    assert.equal(await store.check('xn--fsqu00a.xn--0zwm56d', 3389, pin), 'trusted')
    await store.approve('[2001:0DB8:0000:0000:0000:0000:0000:0001]', 3389, pin)
    assert.equal(await store.check('2001:db8::1', 3389, pin), 'trusted')
    assert.equal(await store.check('2001:db8::2', 3389, pin), 'new')
    await store.approve('192.0.2.1', 3389, pin)
    assert.equal(await store.check('192.0.2.1', 3389, pin), 'trusted')
  })
})

test('invalid API identities are rejected before creating or changing any trust file', async () => {
  await fixture(async ({ file, store }) => {
    for (const [host, port, fingerprint] of [
      ['', 3389, pin], ['user@rdp.example.invalid', 3389, pin], ['https://rdp.example.invalid', 3389, pin],
      ['rdp.example.invalid/path', 3389, pin], ['a..invalid', 3389, pin], ['[192.0.2.1]', 3389, pin],
      ['rdp.example.invalid', 0, pin], ['rdp.example.invalid', '3389', pin], ['rdp.example.invalid', 65536, pin],
      ['rdp.example.invalid', 3389, ''], ['rdp.example.invalid', 3389, pin + '\n'], ['rdp.example.invalid', 3389, ':' + pin],
      ['rdp.example.invalid', 3389, 'zz'.repeat(32)]
    ]) {
      await assert.rejects(store.check(host, port, fingerprint))
      await assert.rejects(store.approve(host, port, fingerprint))
    }
    await assert.rejects(fs.stat(file), { code: 'ENOENT' })
  })
})

test('bad JSON, unsupported schemas, duplicate endpoints and oversized stores fail closed and preserve original bytes', async () => {
  await fixture(async ({ file, store }) => {
    await fs.mkdir(join(file, '..'), { recursive: true })
    for (const source of [
      '{broken', '', JSON.stringify({ version: 2, entries: [] }),
      JSON.stringify({ version: 1, entries: [{ host: 'rdp.example.invalid', port: 3389, fingerprint: 'bad' }] }),
      JSON.stringify({ version: 1, entries: [{ host: 'rdp.example.invalid', port: 3389, fingerprint: pin, password: 'fixture-never-allowed' }] }),
      JSON.stringify({ version: 1, entries: [{ host: 'RDP.Example.Invalid', port: 3389, fingerprint: pin }, { host: 'rdp.example.invalid', port: 3389, fingerprint: otherPin }] }),
      ' '.repeat(1024 * 1024 + 1)
    ]) {
      await fs.writeFile(file, source)
      await assert.rejects(store.check('rdp.example.invalid', 3389, pin), { code: 'certificate-trust-invalid-store' })
      await assert.rejects(store.approve('rdp.example.invalid', 3389, pin), { code: 'certificate-trust-invalid-store' })
      assert.equal(await fs.readFile(file, 'utf8'), source)
    }
    await fs.writeFile(file, JSON.stringify({ version: 1, entries: [] }))
    assert.equal(await store.check('rdp.example.invalid', 3389, pin), 'new')
  })
})

test('concurrent approvals across store instances in the same process preserve every endpoint', async () => {
  await fixture(async ({ file, store }) => {
    const second = createCertificateTrustStore(file)
    await Promise.all(Array.from({ length: 24 }, (_, index) => (index % 2 ? store : second).approve(`host-${index}.example.invalid`, 3389, pin)))
    const data = JSON.parse(await fs.readFile(file, 'utf8'))
    assert.equal(data.entries.length, 24)
    for (let index = 0; index < 24; index++) assert.equal(await second.check(`host-${index}.example.invalid`, 3389, pin), 'trusted')
  })
})

test('entry limits reject an extra endpoint without losing existing pins while still allowing an explicit replacement', async () => {
  await fixture(async ({ file, store }) => {
    await fs.mkdir(join(file, '..'), { recursive: true })
    const entries = Array.from({ length: 2048 }, (_, index) => ({ host: `host-${index}.example.invalid`, port: 3389, fingerprint: pin }))
    await fs.writeFile(file, JSON.stringify({ version: 1, entries }))
    const bytes = await fs.readFile(file)
    assert.equal(await store.check('host-2047.example.invalid', 3389, pin), 'trusted')
    await assert.rejects(store.approve('extra.example.invalid', 3389, pin), { code: 'certificate-trust-limit' })
    assert.deepEqual(await fs.readFile(file), bytes)
    await store.approve('host-2047.example.invalid', 3389, otherPin)
    assert.equal(await store.check('host-2047.example.invalid', 3389, otherPin), 'trusted')
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).entries.length, 2048)
    entries.push({ host: 'extra.example.invalid', port: 3389, fingerprint: pin })
    await fs.writeFile(file, JSON.stringify({ version: 1, entries }))
    await assert.rejects(store.check('host-0.example.invalid', 3389, pin), { code: 'certificate-trust-invalid-store' })
  })
})

test('a failed read is retryable and never replaces the original store', async () => {
  await fixture(async ({ file, store }) => {
    await store.approve('rdp.example.invalid', 3389, pin)
    const original = fs.open, bytes = await fs.readFile(file)
    try {
      fs.open = async (path, ...args) => { if (path === file) throw Object.assign(new Error('fixture I/O failure'), { code: 'EIO' }); return original(path, ...args) }
      await assert.rejects(store.check('rdp.example.invalid', 3389, pin), { code: 'certificate-trust-read-failed' })
    } finally { fs.open = original }
    assert.deepEqual(await fs.readFile(file), bytes)
    assert.equal(await store.check('rdp.example.invalid', 3389, pin), 'trusted')
  })
})

test('atomic replacement failure preserves the old pin, removes its own temporary file, and permits retry', async () => {
  await fixture(async ({ file, store }) => {
    await store.approve('rdp.example.invalid', 3389, pin)
    const bytes = await fs.readFile(file), original = fs.rename
    try {
      fs.rename = async (source, target) => { if (target === file) throw Object.assign(new Error('fixture rename failure'), { code: 'EACCES' }); return original(source, target) }
      await assert.rejects(store.approve('rdp.example.invalid', 3389, otherPin), { code: 'certificate-trust-write-failed' })
    } finally { fs.rename = original }
    assert.deepEqual(await fs.readFile(file), bytes)
    assert.deepEqual(await fs.readdir(join(file, '..')), ['certificates-v1.json'])
    assert.equal(await store.check('rdp.example.invalid', 3389, pin), 'trusted')
    await store.approve('rdp.example.invalid', 3389, otherPin)
    assert.equal(await store.check('rdp.example.invalid', 3389, otherPin), 'trusted')
  })
})

test('a symlink or directory is never read or overwritten as a trust file', async () => {
  await fixture(async ({ root, file, store }) => {
    await fs.mkdir(join(file, '..'), { recursive: true })
    const outside = join(root, 'outside.json'), bytes = JSON.stringify({ version: 1, entries: [] })
    await fs.writeFile(outside, bytes)
    await fs.symlink(outside, file)
    await assert.rejects(store.check('rdp.example.invalid', 3389, pin), { code: 'certificate-trust-read-failed' })
    await assert.rejects(store.approve('rdp.example.invalid', 3389, pin), { code: 'certificate-trust-read-failed' })
    assert.equal(await fs.readFile(outside, 'utf8'), bytes)
    await fs.unlink(file); await fs.mkdir(file)
    await assert.rejects(store.check('rdp.example.invalid', 3389, pin), { code: 'certificate-trust-read-failed' })
  })
})
