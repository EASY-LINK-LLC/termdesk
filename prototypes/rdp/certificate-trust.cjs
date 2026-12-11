'use strict'
const fs = require('node:fs/promises')
const { constants } = require('node:fs')
const { dirname, join, resolve, isAbsolute } = require('node:path')
const { isIP } = require('node:net')
const { domainToASCII } = require('node:url')
const { randomUUID } = require('node:crypto')

const MAX_BYTES = 1024 * 1024, MAX_ENTRIES = 2048
// Store instances in one main process share the same per-file mutation queue.
// No cache is retained: a failed read can be retried and external edits are read.
const queues = new Map()
const failure = code => Object.assign(new Error(code), { code })
function enqueue(file, action) {
  const task = (queues.get(file) || Promise.resolve()).catch(() => {}).then(action)
  const settled = task.catch(() => {})
  queues.set(file, settled)
  void settled.then(() => { if (queues.get(file) === settled) queues.delete(file) })
  return task
}
function hostName(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 1024) throw failure('invalid-certificate-host')
  let host = value.trim()
  if (host.startsWith('[') && host.endsWith(']')) {
    host = host.slice(1, -1)
    if (isIP(host) !== 6) throw failure('invalid-certificate-host')
  }
  if (isIP(host) === 6) {
    // URL canonicalization compresses equivalent IPv6 spellings. Scope IDs are
    // not accepted because they cannot be normalized as a stable network host.
    try { return new URL(`http://[${host}]/`).hostname.slice(1, -1).toLowerCase() }
    catch { throw failure('invalid-certificate-host') }
  }
  if (isIP(host) === 4) return host
  if (/[\s/\\?#@:\[\]%\x00-\x1f\x7f]/.test(host)) throw failure('invalid-certificate-host')
  host = domainToASCII(host.replace(/\.$/, '')).toLowerCase()
  if (!host || host.length > 253 || host.split('.').some(label => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) throw failure('invalid-certificate-host')
  return host
}
function identity(host, port, fingerprint) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw failure('invalid-certificate-port')
  if (typeof fingerprint !== 'string' || !/^(?:[a-f0-9]{64}|(?:[a-f0-9]{2}:){31}[a-f0-9]{2})$/i.test(fingerprint)) throw failure('invalid-certificate-fingerprint')
  return { host: hostName(host), port, fingerprint: fingerprint.replaceAll(':', '').toLowerCase() }
}
const endpoint = entry => JSON.stringify([entry.host, entry.port])
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value)
function parseStore(value) {
  if (!object(value) || Object.keys(value).length !== 2 || value.version !== 1 || !Array.isArray(value.entries) || value.entries.length > MAX_ENTRIES) throw failure('certificate-trust-invalid-store')
  const seen = new Set(), entries = []
  for (const source of value.entries) {
    if (!object(source) || Object.keys(source).length !== 3 || !Object.hasOwn(source, 'host') || !Object.hasOwn(source, 'port') || !Object.hasOwn(source, 'fingerprint')) throw failure('certificate-trust-invalid-store')
    let entry
    try { entry = identity(source.host, source.port, source.fingerprint) }
    catch { throw failure('certificate-trust-invalid-store') }
    const key = endpoint(entry)
    if (seen.has(key)) throw failure('certificate-trust-invalid-store')
    seen.add(key); entries.push(entry)
  }
  return entries
}
async function readStore(file) {
  let handle
  try {
    const info = await fs.lstat(file)
    if (info.isSymbolicLink() || !info.isFile()) throw failure('certificate-trust-read-failed')
    handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
  } catch (error) {
    if (error.code === 'ENOENT') return []
    throw failure('certificate-trust-read-failed')
  }
  try {
    const info = await handle.stat()
    if (!info.isFile()) throw failure('certificate-trust-read-failed')
    if (info.size > MAX_BYTES) throw failure('certificate-trust-invalid-store')
    const buffer = Buffer.alloc(MAX_BYTES + 1)
    let count = 0
    for (;;) {
      const result = await handle.read(buffer, count, buffer.length - count, null)
      count += result.bytesRead
      if (count > MAX_BYTES) throw failure('certificate-trust-invalid-store')
      if (!result.bytesRead) break
    }
    let value
    try { value = JSON.parse(buffer.subarray(0, count).toString('utf8')) }
    catch { throw failure('certificate-trust-invalid-store') }
    return parseStore(value)
  } catch (error) {
    if (error.code === 'certificate-trust-invalid-store' || error.code === 'certificate-trust-read-failed') throw error
    throw failure('certificate-trust-read-failed')
  } finally { await handle.close().catch(() => {}) }
}
async function writeStore(file, entries) {
  const bytes = Buffer.from(JSON.stringify({ version: 1, entries }, null, 2) + '\n')
  if (bytes.length > MAX_BYTES || entries.length > MAX_ENTRIES) throw failure('certificate-trust-limit')
  const directory = dirname(file), temporary = join(directory, `.rdp-trust-${process.pid}-${randomUUID()}.tmp`)
  let handle, created = false
  try {
    await fs.mkdir(directory, { recursive: true, mode: 0o700 })
    handle = await fs.open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600)
    created = true
    await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = null
    await fs.rename(temporary, file)
  } catch { throw failure('certificate-trust-write-failed') }
  finally {
    if (handle) await handle.close().catch(() => {})
    if (created) await fs.rm(temporary, { force: true }).catch(() => {})
  }
}
function createCertificateTrustStore(filename, database) {
  if (typeof filename !== 'string' || !isAbsolute(filename) || filename.includes('\0')) throw new TypeError('invalid-certificate-trust-path')
  const file = resolve(filename)
  const read = async () => {
    if (!database) return readStore(file)
    const value = database.read('known-rdp-certificates-v1.json')
    return value === undefined ? [] : parseStore(JSON.parse(value))
  }
  return {
    check(host, port, fingerprint) {
      return enqueue(file, async () => {
        const wanted = identity(host, port, fingerprint), entries = await read()
        const existing = entries.find(entry => endpoint(entry) === endpoint(wanted))
        return !existing ? 'new' : existing.fingerprint === wanted.fingerprint ? 'trusted' : 'changed'
      })
    },
    approve(host, port, fingerprint) {
      return enqueue(file, async () => {
        const wanted = identity(host, port, fingerprint), entries = await read(), key = endpoint(wanted)
        const index = entries.findIndex(entry => endpoint(entry) === key)
        if (index >= 0) entries[index] = wanted
        else {
          if (entries.length >= MAX_ENTRIES) throw failure('certificate-trust-limit')
          entries.push(wanted)
        }
        entries.sort((a, b) => endpoint(a) < endpoint(b) ? -1 : endpoint(a) > endpoint(b) ? 1 : 0)
        if (database) database.write('known-rdp-certificates-v1.json', JSON.stringify({version:1,entries}))
        else await writeStore(file, entries)
      })
    }
  }
}
module.exports = { createCertificateTrustStore, parseStore }
