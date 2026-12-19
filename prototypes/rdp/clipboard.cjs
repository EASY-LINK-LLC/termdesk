'use strict'
const fs = require('node:fs/promises')
const path = require('node:path')
const { randomUUID, createHash } = require('node:crypto')

const MAX_TEXT = 4096, MAX_ROOTS = 64, MAX_ENTRIES = 512, MAX_DEPTH = 16
const MAX_BYTES = 8 * 1024 * 1024 * 1024
const errorCodes = new Set(['clipboard-not-ready', 'clipboard-inactive', 'clipboard-invalid-files', 'clipboard-files-unavailable', 'clipboard-interface-unavailable', 'clipboard-sync-failed', 'clipboard-paste-failed', 'clipboard-focus-required', 'clipboard-busy', 'clipboard-unsupported', 'clipboard-invalid-data', 'clipboard-read-failed', 'clipboard-write-failed', 'clipboard-transfer-failed', 'clipboard-too-large', 'clipboard-generation-changed', 'clipboard-timeout', 'clipboard-cancelled', 'clipboard-local-changed'])
const failure = code => Object.assign(new Error(code), { code })
const validText = value => typeof value === 'string' && value.length <= MAX_TEXT && !value.includes('\0') && !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/u.test(value)
const validGeneration = value => Number.isSafeInteger(value) && value > 0 && value <= 0xffffffff
function safeName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 && !/[\x00-\x1f\x7f/\\:*?"<>|]/.test(name) && !/[. ]$/.test(name) && !/^(?:\.|\.\.|CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(name)
}
const stamp = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const inside = (root, value) => { const relative = path.relative(root, value); return relative !== '' && !relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative) }

/** Only metadata and controlled status codes leave the main process. */
function createClipboardController(options) {
  const { clipboard, filesNative, send, emit = () => {}, isAllowed, stagingRoot } = options
  const platform = options.platform || process.platform
  const pollIntervalMs = options.pollIntervalMs === undefined ? 500 : options.pollIntervalMs
  const requestTimeoutMs = options.requestTimeoutMs || 10 * 60 * 1000
  const copyIntentTimeoutMs = options.copyIntentTimeoutMs || 5000
  const cancelAckTimeoutMs = options.cancelAckTimeoutMs || 2000
  if (!clipboard || typeof send !== 'function' || typeof isAllowed !== 'function' || typeof stagingRoot !== 'string' || !path.isAbsolute(stagingRoot)) throw new TypeError('invalid clipboard controller options')
  const records = new Map(), ownedDirectories = new Set()
  let selected = null, disposed = false, timer = null, polling = false, localWrites = Promise.resolve(), activation = 0

  function record(session) {
    if (!session || typeof session.id !== 'string' || !session.id) throw failure('clipboard-invalid-session')
    let entry = records.get(session.id)
    if (!entry) {
      entry = { session, retired: false, paused: false, revision: 0, enabled: false, generation: 0, localGeneration: 0, remote: null, ready: null, materializing: null, pending: new Map(), cancellations: new Map(), localStamp: null, explicitFileIdentity: null, publishQueue: Promise.resolve(), sessionDirectory: null, copyIntent: null, copyJob: null }
      records.set(session.id, entry)
    }
    if (entry.session !== session || entry.retired || disposed) throw failure('clipboard-cancelled')
    return entry
  }
  function permitted(entry) { return !disposed && !entry.retired && !entry.paused && selected === entry && isAllowed(entry.session) === true }
  function current(entry, revision) { if (entry.retired || disposed || entry.revision !== revision) throw failure('clipboard-cancelled') }
  function requireAllowed(entry) { if (!permitted(entry)) throw failure('clipboard-inactive') }
  function transmit(entry, packet) {
    try { if (entry.retired || disposed || send(entry.session, packet) === false) throw failure('clipboard-native-unavailable') }
    catch { throw failure('clipboard-native-unavailable') }
  }
  function report(entry, code, background = false) {
    if (entry.retired || disposed) return
    const safe = errorCodes.has(code) ? code : 'clipboard-transfer-failed'
    if (background && platform === 'darwin') {
      if (entry.lastDiagnostic === safe) return
      entry.lastDiagnostic = safe
      emit({ id: entry.session.id, type: 'clipboard-diagnostic', code: safe })
    } else emit({ id: entry.session.id, type: 'clipboard-error', code: safe })
  }
  function status(entry, state, details = {}) { if (!entry.retired && !disposed) emit({ id: entry.session.id, type: 'clipboard-status', state, ...details }) }
  function clearCopyIntent(entry) {
    if (entry.copyIntent) clearTimeout(entry.copyIntent.timer)
    entry.copyIntent = null
  }
  function consumeCopyIntent(entry, generation) {
    const intent = entry.copyIntent
    if (!intent || generation <= intent.baseline || entry.revision !== intent.revision || entry.paused || Date.now() > intent.expires) return null
    clearCopyIntent(entry)
    return intent
  }
  function enabled(entry, value) {
    if (entry.retired || entry.enabled === value) return
    try { transmit(entry, { type: 'clipboard-enable', enabled: value }) }
    catch (error) { entry.enabled = false; if (value) throw error; return }
    entry.enabled = value
  }
  function pending(entry, key, type, data = {}, timeout = 30000) {
    let resolve, reject
    const promise = new Promise((yes, no) => { resolve = yes; reject = no })
    const item = { ...data, key, type, resolve, reject, promise }
    item.timer = setTimeout(() => complete(entry, key, failure('clipboard-timeout')), timeout)
    item.timer.unref?.()
    entry.pending.set(key, item)
    return item
  }
  function complete(entry, key, error, result) {
    const item = entry.pending.get(key)
    if (!item) return false
    clearTimeout(item.timer); entry.pending.delete(key)
    if (error && ['download', 'list'].includes(item.type) && !item.backendFinished) {
      // A pipe write is not proof the native worker has stopped. Keep staging
      // until a matching stopped ACK; no ACK means retain it until disposal.
      let resolve
      const stopped = new Promise(yes => { resolve = yes })
      const cancellation = { resolve, stopped }
      cancellation.timer = setTimeout(() => resolve(false), cancelAckTimeoutMs)
      cancellation.timer.unref?.()
      entry.cancellations.set(key, cancellation)
      item.cleanupAfter = stopped
      try { transmit(entry, { type: 'clipboard-cancel', requestId: key }) }
      catch { clearTimeout(cancellation.timer); resolve(false) }
    }
    if (error) item.reject(error)
    else item.resolve(result)
    return true
  }
  function resetRemote(entry, generation) {
    if (generation <= entry.generation) return false
    entry.generation = generation; entry.remote = null; entry.ready = null; entry.materializing = null
    for (const [key, item] of entry.pending) if (item.type === 'download' || item.type === 'list') complete(entry, key, failure('clipboard-generation-changed'))
    return true
  }
  async function validateFiles(paths, settings = {}) {
    try { return await validateFilesImpl(paths, settings) }
    catch (error) { throw failure(error.code === 'clipboard-too-large' ? error.code : 'clipboard-invalid-files') }
  }
  async function validateFilesImpl(paths, settings = {}) {
    if (!Array.isArray(paths) || !paths.length || paths.length > MAX_ROOTS) throw failure('clipboard-invalid-files')
    const result = [], identities = new Set(), names = new Set()
    let entries = 0, bytes = 0
    let root
    if (settings.within) {
      const stat = await fs.lstat(settings.within)
      root = await fs.realpath(settings.within)
      if (stat.isSymbolicLink() || !stat.isDirectory() || root !== path.resolve(settings.within)) throw failure('clipboard-invalid-files')
    }
    async function walk(filename, depth) {
      if (depth > MAX_DEPTH || ++entries > MAX_ENTRIES) throw failure('clipboard-too-large')
      const stat = await fs.lstat(filename)
      if (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory()) throw failure('clipboard-invalid-files')
      if (stat.isDirectory()) {
        const children = await fs.readdir(filename)
        for (const child of children) {
          if (!safeName(child)) throw failure('clipboard-invalid-files')
          await walk(path.join(filename, child), depth + 1)
        }
      } else {
        if (!Number.isSafeInteger(stat.size) || stat.size < 0 || (bytes += stat.size) > MAX_BYTES) throw failure('clipboard-too-large')
      }
      return stat
    }
    for (const filename of paths) {
      if (typeof filename !== 'string' || filename.length > 32768 || filename.includes('\0') || !path.isAbsolute(filename) || filename.split(/[\\/]/).includes('..')) throw failure('clipboard-invalid-files')
      const resolved = path.resolve(filename)
      if (resolved === path.parse(resolved).root) throw failure('clipboard-invalid-files')
      const source = await fs.lstat(resolved)
      if (source.isSymbolicLink()) throw failure('clipboard-invalid-files')
      // System aliases such as /tmp -> /private/tmp are canonicalized once;
      // symlinks inside the offered tree are never followed.
      const canonical = await fs.realpath(resolved)
      const name = path.basename(canonical), key = name.toLowerCase()
      if (!safeName(name) || names.has(key) || identities.has(canonical) || root && (!inside(root, canonical) || path.dirname(canonical) !== root)) throw failure('clipboard-invalid-files')
      for (const existing of result) if (inside(existing.path, canonical) || inside(canonical, existing.path)) throw failure('clipboard-invalid-files')
      const stat = await walk(canonical, 0)
      if (settings.expected) {
        const expected = settings.expected.find(item => item.name === name)
        if (!expected || expected.directory !== stat.isDirectory() || !expected.directory && expected.size !== stat.size) throw failure('clipboard-invalid-files')
      }
      names.add(key); identities.add(canonical); result.push({ path: canonical, name })
    }
    if (settings.expected && result.length !== settings.expected.length) throw failure('clipboard-invalid-files')
    if (root) {
      const actual = await fs.readdir(root)
      if (actual.length !== result.length || actual.some(name => !names.has(name.toLowerCase()))) throw failure('clipboard-invalid-files')
    }
    return result
  }
  function metadata(value) {
    if (!Array.isArray(value) || !value.length || value.length > MAX_ROOTS) throw failure('clipboard-invalid-data')
    const names = new Set(), indices = new Set()
    let total = 0
    return value.map(item => {
      if (!item || !Number.isSafeInteger(item.index) || item.index < 0 || item.index >= MAX_ENTRIES || indices.has(item.index) || !safeName(item.name) || names.has(item.name.toLowerCase()) || typeof item.directory !== 'boolean' || !Number.isSafeInteger(item.size) || item.size < 0 || (total += item.size) > MAX_BYTES) throw failure('clipboard-invalid-data')
      indices.add(item.index); names.add(item.name.toLowerCase())
      return { index: item.index, name: item.name, size: item.size, directory: item.directory }
    })
  }
  async function localSnapshot() {
    const paths = filesNative?.readFiles ? await filesNative.readFiles() : []
    if (!Array.isArray(paths) || paths.length > MAX_ROOTS) throw failure('clipboard-invalid-files')
    if (paths.length) return { kind: 'files', paths, stamp: stamp(['files', paths]) }
    const text = await clipboard.readText()
    if (!validText(text)) throw failure('clipboard-invalid-data')
    return { kind: 'text', text, stamp: stamp(['text', text]) }
  }
  async function localIdentity() {
    if (filesNative?.readChangeCount) {
      const value = await filesNative.readChangeCount()
      if (!Number.isSafeInteger(value) || value < 0) throw failure('clipboard-read-failed')
      return 'change:' + value
    }
    // Primarily for adapters without an OS change counter. The real macOS
    // adapter uses NSPasteboard.changeCount, including non-text clipboard edits.
    const snapshot = await localSnapshot()
    const formats = clipboard.availableFormats ? await clipboard.availableFormats() : []
    if (!Array.isArray(formats) || formats.some(value => typeof value !== 'string')) throw failure('clipboard-read-failed')
    return 'snapshot:' + stamp([snapshot.stamp, [...formats].sort()])
  }
  async function copyIntent(session) {
    const entry = record(session); requireAllowed(entry)
    if (platform === 'win32') return { armed: false }
    const revision = entry.revision, identity = await localIdentity()
    current(entry, revision); requireAllowed(entry)
    clearCopyIntent(entry)
    const intent = { baseline: entry.generation, identity, revision, expires: Date.now() + copyIntentTimeoutMs }
    intent.timer = setTimeout(() => { if (entry.copyIntent === intent) entry.copyIntent = null }, copyIntentTimeoutMs)
    intent.timer.unref?.()
    entry.copyIntent = intent
    try { transmit(entry, { type: 'clipboard-copy-intent' }) }
    catch (error) { clearCopyIntent(entry); throw error }
    return { armed: true }
  }
  async function writeLocal(entry, action, fingerprint) {
    const revision = entry.revision
    const task = localWrites.catch(() => {}).then(async () => {
      current(entry, revision)
      requireAllowed(entry)
      await action()
      if (!entry.retired) { entry.localStamp = fingerprint; entry.explicitFileIdentity = null }
    })
    localWrites = task.catch(() => {})
    return task
  }
  async function writeFromIntent(entry, intent, action, fingerprint) {
    const task = localWrites.catch(() => {}).then(async () => {
      current(entry, intent.revision)
      if (entry.paused || await localIdentity() !== intent.identity) throw failure('clipboard-local-changed')
      current(entry, intent.revision)
      await action()
      entry.localStamp = fingerprint
      entry.explicitFileIdentity = null
    })
    localWrites = task.catch(() => {})
    return task
  }
  async function pasteFiles(session, plugin = false) {
    const entry = record(session)
    if (!plugin || platform === 'win32') requireAllowed(entry)
    const action = plugin ? 'paste-plugin' : 'paste'
    if (platform !== 'win32') return transmit(entry, { type: 'key', action })
    const request = randomUUID(), item = pending(entry, request, 'paste', {}, 5000)
    try { transmit(entry, { type: 'key', action, request }) }
    catch (error) { complete(entry, request, error) }
    return item.promise
  }
  async function publish(entry, snapshot, revision) {
    current(entry, revision)
    if (!validGeneration(++entry.localGeneration)) throw failure('clipboard-generation-changed')
    const generation = entry.localGeneration, key = 'publish:' + generation
    const item = pending(entry, key, 'publish', { generation, kind: snapshot.kind, count: snapshot.files?.length })
    try {
      transmit(entry, { type: 'clipboard-set', generation, ...(snapshot.plugin ? { plugin: true } : {}), ...(snapshot.kind === 'files' ? { files: snapshot.files } : { text: snapshot.text }) })
    } catch (error) { complete(entry, key, error) }
    return item.promise
  }
  // The main process supplies the fixed plugin. Windows requires the visible target.
  async function offerPlugin(session, filename) {
    const entry = record(session), revision = entry.revision
    const files = await validateFiles([filename])
    current(entry, revision)
    if (files[0].name !== 'TermDeskFiles.exe') throw failure('clipboard-invalid-files')
    if (platform === 'win32') {
      requireAllowed(entry)
      const request = randomUUID(), item = pending(entry, request, 'set-files')
      try { transmit(entry, { type: 'clipboard-set-files', plugin: true, request, paths: [files[0].path] }) }
      catch (error) { complete(entry, request, error) }
      return item.promise
    }
    return publish(entry, { kind: 'files', files, plugin: true }, revision)
  }
  async function toRemote(session, paths) {
    const entry = record(session); requireAllowed(entry)
    const revision = entry.revision
    if (platform === 'win32') {
      if (paths !== undefined) {
        const files = await validateFiles(paths)
        current(entry, revision); requireAllowed(entry)
        const request = randomUUID(), item = pending(entry, request, 'set-files')
        try { transmit(entry, { type: 'clipboard-set-files', request, paths: files.map(file => file.path) }) }
        catch (error) { complete(entry, request, error) }
        return item.promise
      }
      throw failure('clipboard-unsupported')
    }
    return publishLocal(entry, revision, paths)
  }
  function publishLocal(entry, revision, paths, automatic = false) {
    const owner = activation
    const skipPoll = () => automatic && (owner !== activation || !permitted(entry) || entry.copyIntent || entry.copyJob)
    const task = entry.publishQueue.catch(() => {}).then(async () => {
      current(entry, revision)
      if (skipPoll()) return
      requireAllowed(entry)
      // An explicit file offer (drop or generated script) need not be on the OS
      // clipboard. Only a later local copy should replace it during polling.
      const identity = paths !== undefined || automatic && entry.explicitFileIdentity !== null ? await localIdentity() : null
      if (automatic && identity !== null && identity === entry.explicitFileIdentity) return
      const snapshot = paths === undefined ? await localSnapshot() : { kind: 'files', paths, stamp: stamp(['files', paths]) }
      if (automatic && entry.explicitFileIdentity === null && snapshot.stamp === entry.localStamp) return
      const offer = snapshot.kind === 'files' ? { ...snapshot, files: await validateFiles(snapshot.paths) } : snapshot
      current(entry, revision)
      if (skipPoll()) return
      requireAllowed(entry)
      const result = await publish(entry, offer, revision)
      current(entry, revision)
      entry.localStamp = snapshot.stamp
      entry.explicitFileIdentity = paths === undefined ? null : identity
      return result
    })
    entry.publishQueue = task.catch(() => {})
    return task
  }
  async function newDirectory(entry, revision) {
    try { return await newDirectoryImpl(entry, revision) }
    catch (error) { throw failure(error.code === 'clipboard-cancelled' ? error.code : 'clipboard-invalid-staging') }
  }
  async function newDirectoryImpl(entry, revision) {
    await fs.mkdir(stagingRoot, { recursive: true, mode: 0o700 })
    const baseStat = await fs.lstat(stagingRoot)
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) throw failure('clipboard-invalid-staging')
    const base = await fs.realpath(stagingRoot)
    if (!entry.sessionDirectory) {
      const directory = await fs.mkdtemp(path.join(base, 'session-'))
      ownedDirectories.add(directory)
      if (entry.retired || disposed || entry.revision !== revision) { await fs.rm(directory, { recursive: true, force: true }); ownedDirectories.delete(directory); throw failure('clipboard-cancelled') }
      entry.sessionDirectory = directory
    }
    current(entry, revision)
    const directory = await fs.mkdtemp(path.join(entry.sessionDirectory, 'request-'))
    if (entry.retired || disposed || entry.revision !== revision) { await fs.rm(directory, { recursive: true, force: true }); throw failure('clipboard-cancelled') }
    return directory
  }
  async function materialize(session) {
    const entry = record(session); requireAllowed(entry)
    return materializeAuthorized(entry, entry.revision)
  }
  async function materializeAuthorized(entry, revision) {
    current(entry, revision)
    if (entry.paused) throw failure('clipboard-cancelled')
    if (entry.ready && entry.ready.generation === entry.generation) {
      const files = await validateFiles(entry.ready.paths, { within: entry.ready.directory, expected: entry.ready.expected })
      current(entry, revision)
      return files.map(file => file.path)
    }
    if (entry.materializing) return entry.materializing
    if (entry.remote?.kind !== 'files') throw failure('clipboard-no-files')
    const generation = entry.generation, expected = platform !== 'win32' ? entry.remote.files : null
    const task = (async () => {
      const directory = await newDirectory(entry, revision)
      const requestId = randomUUID(), item = pending(entry, requestId, platform === 'win32' ? 'list' : 'download', { directory, generation, expected }, requestTimeoutMs)
      try {
        transmit(entry, platform === 'win32' ? { type: 'clipboard-files-list', request: requestId, generation, directory } : { type: 'clipboard-files-request', requestId, generation, directory })
        const paths = await item.promise
        current(entry, revision)
        if (entry.generation !== generation) throw failure('clipboard-generation-changed')
        entry.ready = { generation, paths, directory, expected }
        return [...paths]
      } catch (error) {
        // Do not delay the UI rejection while waiting for the native stop ACK.
        void Promise.resolve(item.cleanupAfter ?? true).then(stopped => stopped ? fs.rm(directory, { recursive: true, force: true }) : undefined).catch(() => {})
        throw error
      }
    })()
    entry.materializing = task
    try { return await task }
    finally { if (entry.materializing === task) entry.materializing = null }
  }
  async function copyFilesFromIntent(entry, intent) {
    if (!filesNative?.writeFiles) throw failure('clipboard-unsupported')
    const generation = entry.generation, count = entry.remote.files.length
    status(entry, 'busy', { kind: 'files', generation, count })
    const task = (async () => {
      try {
        const paths = await materializeAuthorized(entry, intent.revision)
        if (entry.generation !== generation) throw failure('clipboard-generation-changed')
        await writeFromIntent(entry, intent, () => filesNative.writeFiles([...paths]), stamp(['files', paths]))
        status(entry, 'ready', { kind: 'files', generation, count: paths.length })
      } catch (error) {
        status(entry, 'error', { kind: 'files', generation, code: errorCodes.has(error.code) ? error.code : 'clipboard-transfer-failed' })
        throw error
      }
    })()
    entry.copyJob = task
    try { await task }
    finally { if (entry.copyJob === task) entry.copyJob = null }
  }
  async function toLocal(session) {
    const entry = record(session); requireAllowed(entry)
    if (platform === 'win32') throw failure('clipboard-unsupported')
    if (entry.remote?.kind === 'files') {
      if (!filesNative?.writeFiles) throw failure('clipboard-unsupported')
      const paths = await materialize(session)
      await writeLocal(entry, () => filesNative.writeFiles([...paths]), stamp(['files', paths]))
      return { kind: 'files', count: paths.length }
    }
    if (entry.remote?.kind !== 'text') throw failure('clipboard-empty')
    const text = entry.remote.text
    await writeLocal(entry, () => clipboard.writeText(text), stamp(['text', text]))
    return { kind: 'text' }
  }
  async function localFiles(session) {
    const entry = record(session)
    if (entry.paused) throw failure('clipboard-cancelled')
    if (!entry.ready || entry.ready.generation !== entry.generation) throw failure('clipboard-files-not-ready')
    const revision = entry.revision
    const files = await validateFiles(entry.ready.paths, { within: entry.ready.directory, expected: entry.ready.expected })
    current(entry, revision)
    return files.map(file => file.path)
  }
  async function observe(session, event) {
    if (!event || typeof event.type !== 'string' || !event.type.startsWith('clipboard-')) return false
    // Session retirement must still accept its outstanding cancellation ACKs.
    const existing = records.get(session?.id), cancelledId = event.requestId ?? event.request
    if (existing?.session === session && event.type === 'clipboard-error' && event.code === 'clipboard-cancelled' && typeof cancelledId === 'string') {
      const cancellation = existing.cancellations.get(cancelledId)
      if (cancellation) {
        clearTimeout(cancellation.timer); existing.cancellations.delete(cancelledId)
        cancellation.resolve(true)
        return true
      }
    }
    let entry
    try { entry = record(session) } catch { return true }
    const passive = !entry.copyIntent && !event.requestId && !event.request
    try {
      if (event.type === 'clipboard-published') {
        if (!validGeneration(event.generation)) throw failure('clipboard-invalid-data')
        const key = 'publish:' + event.generation, item = entry.pending.get(key)
        if (item?.type === 'publish') complete(entry, key, event.success === true ? null : failure('clipboard-transfer-failed'), { kind: item.kind, count: item.count, generation: item.generation })
      } else if (['clipboard-set-files', 'clipboard-paste'].includes(event.type)) {
        const item = entry.pending.get(event.request)
        if (item && event.type === 'clipboard-' + item.type) {
          const code = errorCodes.has(event.code) ? event.code : 'clipboard-transfer-failed'
          complete(entry, event.request, event.success === true ? null : failure(code), { kind: item.type === 'set-files' ? 'files' : 'clipboard' })
        }
      } else if (event.type === 'clipboard-text') {
        if (!validGeneration(event.generation) || !validText(event.text)) throw failure('clipboard-invalid-data')
        const intent = consumeCopyIntent(entry, event.generation)
        if ((!permitted(entry) && !intent) || !resetRemote(entry, event.generation)) return true
        entry.remote = { kind: 'text', text: event.text }
        emit({ id: session.id, type: 'clipboard-files', generation: event.generation, files: [] })
        if (intent) {
          await writeFromIntent(entry, intent, () => clipboard.writeText(event.text), stamp(['text', event.text]))
          status(entry, 'ready', { kind: 'text', generation: event.generation })
        } else await writeLocal(entry, () => clipboard.writeText(event.text), stamp(['text', event.text]))
      } else if (event.type === 'clipboard-files') {
        if (!validGeneration(event.generation)) throw failure('clipboard-invalid-data')
        const files = Array.isArray(event.files) && event.files.length === 0 ? [] : metadata(event.files)
        const intent = consumeCopyIntent(entry, event.generation)
        if (!resetRemote(entry, event.generation)) return true
        entry.remote = files.length ? { kind: 'files', files } : null
        if (permitted(entry) || intent) emit({ id: session.id, type: 'clipboard-files', generation: event.generation, files: files.map(file => ({ ...file })) })
        if (files.length && intent) await copyFilesFromIntent(entry, intent)
      } else if (event.type === 'clipboard-files-ready' || event.type === 'clipboard-files-list') {
        const key = event.type === 'clipboard-files-ready' ? event.requestId : event.request, item = entry.pending.get(key)
        if (!item || !['download', 'list'].includes(item.type)) return true
        if (event.type === 'clipboard-files-ready' && event.generation !== item.generation || event.type === 'clipboard-files-list' && event.generation !== undefined && event.generation !== item.generation || entry.generation !== item.generation || event.success === false) { complete(entry, key, failure('clipboard-generation-changed')); return true }
        item.backendFinished = true
        try {
          const files = await validateFiles(event.paths, { within: item.directory, expected: item.expected })
          if (!entry.retired && entry.pending.get(key) === item) complete(entry, key, null, files.map(file => file.path))
        } catch (error) { complete(entry, key, failure(error.code || 'clipboard-invalid-files')) }
      } else if (event.type === 'clipboard-error') {
        // A format read has no publish ID. It must not reject an unrelated
        // paste or file transfer when macOS restores the window's focus.
        const readFailure = !event.requestId && !event.request && !validGeneration(event.generation) &&
          ['clipboard-read-failed', 'clipboard-read-timeout', 'clipboard-invalid-text', 'clipboard-invalid-files'].includes(event.code)
        const code = event.code === 'clipboard-invalid-text' ? 'clipboard-invalid-data'
          : event.code === 'clipboard-read-timeout' ? 'clipboard-timeout'
          : errorCodes.has(event.code) ? event.code : 'clipboard-transfer-failed'
        if (platform === 'darwin' && readFailure) {
          if (entry.copyIntent) clearCopyIntent(entry)
          report(entry, code, passive)
          return true
        }
        if (typeof event.requestId === 'string') complete(entry, event.requestId, failure(code))
        else if (typeof event.request === 'string') complete(entry, event.request, failure(code))
        else if (validGeneration(event.generation)) complete(entry, 'publish:' + event.generation, failure(code))
        else for (const [key, item] of entry.pending) {
          // The Mac bridge always identifies failed downloads by requestId.
          if (platform !== 'darwin' || item.type === 'publish') complete(entry, key, failure(code))
        }
        report(entry, code, passive)
      }
    } catch (error) { report(entry, error.code, passive) }
    return true
  }
  async function poll() {
    if (disposed || polling || !selected || platform === 'win32') return
    const entry = selected, revision = entry.revision
    try {
      enabled(entry, permitted(entry))
      if (!permitted(entry)) return
      if (entry.copyIntent || entry.copyJob) return
      polling = true
      await publishLocal(entry, revision, undefined, true)
    } catch (error) { if (permitted(entry)) report(entry, error.code, true) }
    finally { polling = false }
  }
  function activate(session) {
    const previous = selected, next = session ? record(session) : null
    if (previous !== next) {
      activation++
      if (previous) {
        enabled(previous, false)
        if (platform === 'win32') {
          previous.revision++
          for (const [key, item] of previous.pending) {
            if (item.type === 'set-files' || item.type === 'paste') complete(previous, key, failure('clipboard-cancelled'))
          }
        }
      }
      selected = next
    }
    if (next) { next.paused = false; enabled(next, permitted(next)) }
    if (!timer && next && platform !== 'win32' && pollIntervalMs > 0) { timer = setInterval(() => { void poll() }, pollIntervalMs); timer.unref?.() }
    if (!next && timer) { clearInterval(timer); timer = null }
  }
  function disposeSession(session) {
    const entry = records.get(session?.id)
    if (!entry || entry.session !== session || entry.retired) return
    if (selected === entry) activate(null)
    cancelPending(session)
    entry.retired = true
    entry.remote = null; entry.ready = null
    // Successful staging remains until controller disposal so a published local
    // file clipboard/native drag does not immediately point at deleted files.
  }
  function cancelPending(session) {
    const entry = records.get(session?.id)
    if (!entry || entry.session !== session || entry.retired || disposed) return
    entry.paused = true; entry.revision++
    clearCopyIntent(entry)
    entry.localStamp = null
    entry.explicitFileIdentity = null
    enabled(entry, false)
    for (const key of entry.pending.keys()) complete(entry, key, failure('clipboard-cancelled'))
    entry.materializing = null
  }
  async function dispose() {
    if (disposed) return
    if (timer) { clearInterval(timer); timer = null }
    for (const entry of records.values()) disposeSession(entry.session)
    disposed = true
    // The caller waits for helper exit before disposing the whole controller.
    for (const entry of records.values()) for (const item of entry.cancellations.values()) { clearTimeout(item.timer); item.resolve(true) }
    await Promise.all([...ownedDirectories].map(directory => fs.rm(directory, { recursive: true, force: true }).catch(() => {})))
    ownedDirectories.clear(); records.clear()
  }
  return { activate, observe, offerPlugin, pasteFiles, toRemote, toLocal, copyIntent, materialize, prepareFiles: materialize, localFiles, poll, cancelPending, disposeSession, dispose }
}

module.exports = { createClipboardController }
