'use strict'
const { randomUUID } = require('node:crypto')
const { lstat, realpath, mkdir, readdir, open, rm } = require('node:fs/promises')
const { createReadStream, constants } = require('node:fs')
const { pipeline } = require('node:stream/promises')
const { basename, isAbsolute, join } = require('node:path')

async function copyEntry(source, destination, signal, created = () => {}) {
  signal.throwIfAborted()
  const stat = await lstat(source)
  if (stat.isSymbolicLink() || !stat.isFile() && !stat.isDirectory()) throw new Error('invalid-source')
  if (stat.isDirectory()) {
    await mkdir(destination, { mode: 0o700 }); created()
    for (const name of await readdir(source)) await copyEntry(join(source, name), join(destination, name), signal)
  } else {
    const file = await open(destination, 'wx', 0o600); created()
    try { await pipeline(createReadStream(source, { flags: constants.O_RDONLY | (constants.O_NOFOLLOW || 0), highWaterMark: 64 * 1024 }), file.createWriteStream(), { signal }) }
    finally { await file.close().catch(() => {}) }
  }
}

// Native file promises keep the drag gesture alive while RDP materializes its
// clipboard snapshot. Paths never cross into the renderer.
function createFileDragController({ bridge, handle, materialize, notify, timeoutMs = 30000 }) {
  const batches = new Map()
  function cancel(token) {
    const batch = batches.get(token)
    if (!batch) return
    batches.delete(token); clearTimeout(batch.timer)
    batch.abort.abort()
    for (const item of batch.items.values()) if (!item.done) { item.done = true; try { bridge.complete(item.id, '已取消') } catch {} }
    try { bridge.cancel(token) } catch {}
  }
  function finish(batch) {
    if (batch.ended && [...batch.items.values()].every(item => item.done)) cancel(batch.token)
  }
  function start(session, files) {
    if (!bridge || !Array.isArray(files) || !files.length || files.length > 64) throw new Error('请先在远端复制要拖出的文件')
    const names = new Set(), items = new Map()
    for (const file of files) {
      if (typeof file.name !== 'string' || !file.name || file.name.length > 255 || /[\\/\x00-\x1f]/.test(file.name) || ['.', '..'].includes(file.name) || names.has(file.name)) throw new Error('文件清单无效')
      names.add(file.name)
      const item = { id: randomUUID(), name: file.name, directory: file.directory === true, done: false, writing: false }
      items.set(item.id, item)
    }
    const token = randomUUID(), batch = { token, session: session.id, items, ended: false, timer: null, abort: new AbortController() }
    // Authorize and begin exactly this snapshot while the drag still has focus.
    const ready = Promise.resolve(materialize(session))
    ready.catch(() => {})
    batches.set(token, batch)
    batch.timer = setTimeout(() => cancel(token), timeoutMs); batch.timer.unref?.()
    try {
      bridge.startDrag(handle(), [...items.values()].map(({ id, name, directory }) => ({ id, name, directory })), token, event => {
        if (batches.get(token) !== batch || event.token !== token) return
        if (event.type === 'end') { if (event.cancelled) return cancel(token); batch.ended = true; finish(batch); return }
        const item = items.get(event.itemId)
        if (event.type !== 'write' || !item || item.writing || item.done) return
        item.writing = true; clearTimeout(batch.timer)
        void (async () => {
          let error, ownsDestination = false
          try {
            if (typeof event.destination !== 'string' || !isAbsolute(event.destination) || event.destination.includes('\0') || basename(event.destination) !== item.name) throw new Error('invalid-destination')
            const paths = await ready
            if (batches.get(token) !== batch) return
            const source = paths.find(path => basename(path) === item.name)
            if (!source || await realpath(source) !== source || (await lstat(source)).isSymbolicLink()) throw new Error('invalid-source')
            await copyEntry(source, event.destination, batch.abort.signal, () => { ownsDestination = true })
          } catch {
            if (ownsDestination) await rm(event.destination, { recursive: true, force: true }).catch(() => {})
            error = '文件拖出失败，请重新复制后重试'
            if (batches.get(token) === batch) notify(session, error)
          }
          finally {
            if (batches.get(token) === batch && !item.done) { item.done = true; try { bridge.complete(item.id, error) } catch {}; finish(batch) }
          }
        })()
      })
    } catch (error) { cancel(token); throw error }
  }
  return { start, cancelSession(id) { for (const [token, batch] of batches) if (batch.session === id) cancel(token) }, dispose() { for (const token of [...batches.keys()]) cancel(token) } }
}
async function saveClipboardFiles(paths, directory, signal) {
  for (const source of paths) {
    signal.throwIfAborted()
    const target = join(directory, basename(source))
    let created = false
    try {
      await copyEntry(source, target, signal, () => { created = true })
    } catch (error) {
      if (created) await rm(target, { recursive: true, force: true })
      if (error.code === 'EEXIST') throw new Error('本机已有同名项目：' + basename(source))
      throw error
    }
  }
}
module.exports = { createFileDragController, saveClipboardFiles }
