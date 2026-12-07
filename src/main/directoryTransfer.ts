import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, realpath, readdir, mkdir, open, rename, link, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { SFTPWrapper, Stats } from 'ssh2'
import { localPathKey, sameLocalPath } from './localPaths'

interface Options {
 direction: 'upload' | 'download'
 localPath: string
 remotePath: string
 sftp: SFTPWrapper
 signal: AbortSignal
 confirm(message: string, detail: string): Promise<boolean>
 progress(done: number, total: number): void
}
interface Entry { parts: string[]; directory: boolean; size: number }
interface Attributes { size: number; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }
const MAX_ENTRIES = 20000
const MAX_DEPTH = 64

/** Only these controlled messages should be forwarded through the file-service boundary. */
export class DirectoryTransferError extends Error {
 readonly code = 'DIRECTORY_TRANSFER'
 constructor(message: string, readonly partial = false, readonly cancelled = false, readonly cleanupFailed = false) {
  super(message)
  this.name = 'DirectoryTransferError'
 }
}
function checkedName(value: unknown, local = false): string {
 if (typeof value !== 'string' || !value || value.length > 255 || value === '.' || value === '..' || /[\\/\x00-\x1f]/.test(value)) throw new DirectoryTransferError('目录中包含无效文件名称')
 if (local && process.platform === 'win32' && (/[<>:"|?*]/.test(value) || /[. ]$/.test(value) || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.|$)/i.test(value))) throw new DirectoryTransferError('目录中包含不适用于 Windows 的文件名称')
 return value
}
function remoteAbsolute(value: string): string {
 if (typeof value !== 'string' || value.length > 4096 || value.includes('\0') || !posix.isAbsolute(value)) throw new DirectoryTransferError('目录路径无效')
 const result = posix.normalize(value)
 if (result === '/') throw new DirectoryTransferError('不能递归传输根目录')
 checkedName(posix.basename(result))
 return result
}
function child(base: string, parts: string[], local: boolean): string {
 if (parts.length > MAX_DEPTH) throw new DirectoryTransferError('目录层级超过 64 层')
 for (const part of parts) checkedName(part, local)
 const result = local ? join(base, ...parts) : posix.join(base, ...parts)
 const rel = local ? relative(base, result) : posix.relative(base, result)
 if (rel === '..' || rel.startsWith('../') || rel.startsWith('..\\') || (local ? isAbsolute(rel) : posix.isAbsolute(rel)) || result.length > 4096) throw new DirectoryTransferError('目录路径超出传输范围')
 return result
}
function remoteCall<T>(work: (done: (error: Error | null | undefined, result: T) => void) => void): Promise<T> {
 return new Promise((yes, no) => work((error, value) => error ? no(error) : yes(value)))
}
function remoteOperation(work: (done: (error?: Error | null) => void) => void): Promise<void> {
 return new Promise((yes, no) => work(error => error ? no(error) : yes()))
}
const missing = (error: unknown) => (error as { code?: number | string })?.code === 2 || (error as { code?: string })?.code === 'ENOENT'
const remoteStat = (sftp: SFTPWrapper, path: string) => remoteCall<Stats>(done => sftp.lstat(path, done))
async function optionalLocal(path: string) { try { return await lstat(path) } catch (error) { if (missing(error)) return undefined; throw error } }
async function optionalRemote(sftp: SFTPWrapper, path: string) { try { return await remoteStat(sftp, path) } catch (error) { if (missing(error)) return undefined; throw error } }
function regularDirectory(attrs: Attributes) { if (attrs.isSymbolicLink() || !attrs.isDirectory()) throw new DirectoryTransferError('仅支持普通目录，不跟随符号链接') }
function regularFile(attrs: Attributes) { if (attrs.isSymbolicLink() || !attrs.isFile()) throw new DirectoryTransferError('目录中仅支持普通文件，不跟随符号链接') }
function size(attrs: Attributes) { if (!Number.isSafeInteger(attrs.size) || attrs.size < 0) throw new DirectoryTransferError('文件大小无效'); return attrs.size }

async function localDirectory(base: string, parts: string[]): Promise<string> {
 // The base is canonicalized before use. Check every descendant without following links.
 for (let length = 0; length <= parts.length; length++) {
  const path = child(base, parts.slice(0, length), true)
  regularDirectory(await lstat(path))
  if (!sameLocalPath(await realpath(path), path)) throw new DirectoryTransferError('目录路径超出传输范围或包含符号链接')
 }
 return child(base, parts, true)
}
async function remoteDirectory(sftp: SFTPWrapper, base: string, parts: string[]): Promise<string> {
 for (let length = 0; length <= parts.length; length++) regularDirectory(await remoteStat(sftp, child(base, parts.slice(0, length), false)))
 return child(base, parts, false)
}
async function planLocal(base: string, signal: AbortSignal): Promise<Entry[]> {
 regularDirectory(await lstat(base))
 const plan: Entry[] = [], pending: string[][] = [[]]
 while (pending.length) {
  signal.throwIfAborted()
  const parts = pending.pop()!
  const path = await localDirectory(base, parts)
  const names = await readdir(path)
  if (plan.length + names.length > MAX_ENTRIES) throw new DirectoryTransferError('目录超过 20000 项，请选择更小的目录')
  for (const name of names) {
   signal.throwIfAborted()
   const next = [...parts, checkedName(name)]
   const source = child(base, next, true), attrs = await lstat(source)
   if (attrs.isSymbolicLink()) throw new DirectoryTransferError('目录中包含符号链接，已停止传输')
   if (attrs.isDirectory()) { plan.push({ parts: next, directory: true, size: 0 }); pending.push(next) }
   else { regularFile(attrs); plan.push({ parts: next, directory: false, size: size(attrs) }) }
  }
 }
 return plan
}
async function planRemote(sftp: SFTPWrapper, base: string, signal: AbortSignal): Promise<Entry[]> {
 regularDirectory(await remoteStat(sftp, base))
 const plan: Entry[] = [], pending: string[][] = [[]], seen = new Set<string>()
 let canonicalRoot: string | undefined
 while (pending.length) {
  signal.throwIfAborted()
  const parts = pending.pop()!, path = await remoteDirectory(sftp, base, parts)
  const canonical = remoteAbsolute(await remoteCall<string>(done => sftp.realpath(path, done)))
  canonicalRoot ??= canonical
  const within = posix.relative(canonicalRoot, canonical)
  if (within === '..' || within.startsWith('../') || posix.isAbsolute(within)) throw new DirectoryTransferError('目录路径超出传输范围')
  if (seen.has(canonical)) throw new DirectoryTransferError('目录包含循环路径，已停止传输')
  seen.add(canonical)
  const entries = (await remoteCall<import('ssh2').FileEntryWithStats[]>(done => sftp.readdir(path, done))).filter(entry => entry.filename !== '.' && entry.filename !== '..')
  if (plan.length + entries.length > MAX_ENTRIES) throw new DirectoryTransferError('目录超过 20000 项，请选择更小的目录')
  const names = new Set<string>()
  for (const entry of entries) {
   signal.throwIfAborted()
   const name = checkedName(entry.filename, true)
   const key = localPathKey(name)
   if (names.has(key)) throw new DirectoryTransferError('目录包含重复文件名称，已停止传输')
   names.add(key)
   const next = [...parts, name], source = child(base, next, false), attrs = await remoteStat(sftp, source)
   child(base, next, true)
   if (attrs.isSymbolicLink()) throw new DirectoryTransferError('目录中包含符号链接，已停止传输')
   if (attrs.isDirectory()) { plan.push({ parts: next, directory: true, size: 0 }); pending.push(next) }
   else { regularFile(attrs); plan.push({ parts: next, directory: false, size: size(attrs) }) }
  }
 }
 return plan
}

/** Directory copies are incremental. Completed target files/directories are retained after cancellation. */
export async function transferDirectory(options: Options): Promise<void> {
 const { direction, sftp, signal, confirm, progress } = options
 let changed = false, cleanupFailed = false, commitInFlight = false
 let cleanup: (() => Promise<void>) | undefined
 try {
  signal.throwIfAborted()
  if (direction !== 'upload' && direction !== 'download') throw new DirectoryTransferError('目录传输方向无效')
  if (!isAbsolute(options.localPath) || options.localPath.includes('\0') || resolve(options.localPath) === dirname(resolve(options.localPath))) throw new DirectoryTransferError('不能递归传输根目录或无效本地路径')
  const remote = remoteAbsolute(options.remotePath)
  checkedName(basename(options.localPath), true)
  // FileService supplies a path within an authorized parent. Preserve that canonical parent.
  const localParent = await realpath(dirname(options.localPath))
  const local = join(localParent, basename(options.localPath))
  if (direction === 'upload') regularDirectory(await lstat(local))
  const sourceLocal = direction === 'upload' ? await realpath(local) : local
  const plan = direction === 'upload' ? await planLocal(sourceLocal, signal) : await planRemote(sftp, remote, signal)
  const total = plan.reduce((sum, entry) => {
   const value = sum + entry.size
   if (!Number.isSafeInteger(value)) throw new DirectoryTransferError('目录总大小超过支持范围')
   return value
  }, 0)
  let done = 0
  progress(0, total)
  signal.throwIfAborted()
  const existing = direction === 'upload' ? await optionalRemote(sftp, remote) : await optionalLocal(local)
  if (existing) {
   regularDirectory(existing)
   if (!await confirm(direction === 'upload' ? '合并远程目录？' : '合并本地目录？', (direction === 'upload' ? remote : local) + '\n将复制所选目录中的文件，已有同名文件仍需确认覆盖。')) throw new DirectoryTransferError('已取消目录传输', false, true)
  } else {
   signal.throwIfAborted(); commitInFlight = true
   if (direction === 'upload') await remoteOperation(cb => sftp.mkdir(remote, { mode: 0o700 }, cb))
   else await mkdir(local, { mode: 0o700 })
   changed = true; commitInFlight = false
  }
  signal.throwIfAborted()
  const directories = plan.filter(entry => entry.directory).sort((a, b) => a.parts.length - b.parts.length)
  for (const entry of directories) {
   signal.throwIfAborted()
   if (direction === 'upload') {
    await remoteDirectory(sftp, remote, entry.parts.slice(0, -1))
    const path = child(remote, entry.parts, false), current = await optionalRemote(sftp, path)
    if (current) regularDirectory(current)
    else { signal.throwIfAborted(); commitInFlight = true; await remoteOperation(cb => sftp.mkdir(path, { mode: 0o700 }, cb)); changed = true; commitInFlight = false }
   } else {
    await localDirectory(local, entry.parts.slice(0, -1))
    const path = child(local, entry.parts, true), current = await optionalLocal(path)
    if (current) regularDirectory(current)
    else { signal.throwIfAborted(); commitInFlight = true; await mkdir(path, { mode: 0o700 }); changed = true; commitInFlight = false }
   }
  }
  for (const entry of plan.filter(entry => !entry.directory)) {
   signal.throwIfAborted()
   const localFile = child(direction === 'upload' ? sourceLocal : local, entry.parts, true)
   const remoteFile = child(remote, entry.parts, false)
   const parentParts = entry.parts.slice(0, -1)
   if (direction === 'upload') {
    await localDirectory(sourceLocal, parentParts)
    const source = await lstat(localFile); regularFile(source)
    if (size(source) !== entry.size) throw new DirectoryTransferError('源文件在传输期间发生变化')
    await remoteDirectory(sftp, remote, parentParts)
   } else {
    await remoteDirectory(sftp, remote, parentParts)
    const source = await remoteStat(sftp, remoteFile); regularFile(source)
    if (size(source) !== entry.size) throw new DirectoryTransferError('源文件在传输期间发生变化')
    await localDirectory(local, parentParts)
   }
   const target = direction === 'upload' ? await optionalRemote(sftp, remoteFile) : await optionalLocal(localFile)
   if (target) {
    regularFile(target)
    if (!await confirm(direction === 'upload' ? '覆盖远程文件？' : '覆盖本地文件？', direction === 'upload' ? remoteFile : localFile)) throw new DirectoryTransferError('已取消目录传输', changed, true)
    if (direction === 'upload' && typeof sftp.ext_openssh_rename !== 'function') throw new DirectoryTransferError('服务器不支持安全覆盖，原文件未被覆盖')
   }
   signal.throwIfAborted()
   const partial = direction === 'upload' ? posix.join(posix.dirname(remoteFile), '.termdesk-' + randomUUID() + '.part') : join(dirname(localFile), '.termdesk-' + randomUUID() + '.part')
   let transferred = 0
   const meter = new Transform({ transform(chunk: Buffer, _encoding, next) {
    try {
     transferred += chunk.length
     if (transferred > entry.size) throw new DirectoryTransferError('源文件在传输期间发生变化')
     done += chunk.length
     progress(done, total)
     next(null, chunk)
    } catch (error) { next(error instanceof Error ? error : new Error('传输进度回调失败')) }
   } })
   if (direction === 'upload') {
    const handle = await open(localFile, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))
    try {
     const source = await handle.stat(); regularFile(source)
     if (source.size !== entry.size) throw new DirectoryTransferError('源文件在传输期间发生变化')
     const writer = sftp.createWriteStream(partial, { flags: 'wx', mode: 0o600 })
     writer.once('open', () => { cleanup = () => remoteOperation(cb => sftp.unlink(partial, cb)) })
     await pipeline(handle.createReadStream(), meter, writer, { signal })
    } finally { await handle.close().catch(() => {}) }
   } else {
    const handle = await open(partial, 'wx', 0o600)
    cleanup = () => unlink(partial)
    try { await pipeline(sftp.createReadStream(remoteFile), meter, handle.createWriteStream(), { signal }) } finally { await handle.close().catch(() => {}) }
   }
   signal.throwIfAborted()
   if (transferred !== entry.size) throw new DirectoryTransferError('源文件在传输期间发生变化')
   if (direction === 'upload') {
    await remoteDirectory(sftp, remote, parentParts)
    const current = await optionalRemote(sftp, remoteFile)
    if (target) {
     if (!current || current.isSymbolicLink() || !current.isFile() || current.size !== target.size || current.mtime !== (target as Stats).mtime) throw new DirectoryTransferError('目标已变化，原文件未被覆盖')
     signal.throwIfAborted(); commitInFlight = true
     try { await remoteOperation(cb => sftp.ext_openssh_rename(partial, remoteFile, cb)) } catch (error) {
      if ((error as { code?: number })?.code === 8) { commitInFlight = false; throw new DirectoryTransferError('服务器不支持安全覆盖，原文件未被覆盖') }
      throw error
     }
    } else {
     if (current) throw new DirectoryTransferError('目标已变化，原文件未被覆盖')
     signal.throwIfAborted(); commitInFlight = true
     await remoteOperation(cb => sftp.rename(partial, remoteFile, cb))
    }
   } else {
    await localDirectory(local, parentParts)
    const current = await optionalLocal(localFile)
    if (target) {
     const previous = target as Awaited<ReturnType<typeof lstat>>
     if (!current || current.isSymbolicLink() || !current.isFile() || current.ino !== previous.ino || current.dev !== previous.dev || current.size !== previous.size || current.mtimeMs !== previous.mtimeMs) throw new DirectoryTransferError('目标已变化，原文件未被覆盖')
     signal.throwIfAborted(); commitInFlight = true
     await rename(partial, localFile)
    } else { signal.throwIfAborted(); commitInFlight = true; await link(partial, localFile); await unlink(partial) }
   }
   cleanup = undefined
   changed = true; commitInFlight = false
  }
  progress(done, total)
 } catch (error) {
  if (cleanup) try { await cleanup() } catch { cleanupFailed = true }
  const cancelled = signal.aborted || error instanceof DirectoryTransferError && error.cancelled
  const original = error instanceof DirectoryTransferError ? error.message : cancelled ? '已取消目录传输' : '目录传输失败，请检查连接、权限和目标路径'
  const partial = changed || commitInFlight || error instanceof DirectoryTransferError && error.partial
  const suffix = (partial ? '；部分文件或目录可能已完成，请检查目标目录' : '') + (cleanupFailed ? '；本次临时文件可能残留' : '')
  throw new DirectoryTransferError(original + suffix, partial, cancelled, cleanupFailed)
 }
}
