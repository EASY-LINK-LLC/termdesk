import { randomUUID } from 'node:crypto'
import { posix } from 'node:path'
import { Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { SFTPWrapper, Stats } from 'ssh2'
import { DirectoryTransferError } from './directoryTransfer'

interface Options {
 sourceSftp: SFTPWrapper
 targetSftp: SFTPWrapper
 sourcePath: string
 targetPath: string
 sameServer?: boolean
 signal: AbortSignal
 confirm(message: string, detail: string): Promise<boolean>
 progress(done: number, total: number): void
}
interface Entry { parts: string[]; directory: boolean; size: number; mtime?: number }
const MAX_ENTRIES = 20000, MAX_DEPTH = 64
const failure = (message: string) => new DirectoryTransferError(message)
function name(value: unknown): string {
 if (typeof value !== 'string' || !value || value.length > 255 || value === '.' || value === '..' || /[\\/\x00-\x1f]/.test(value)) throw failure('目录中包含无效文件名称')
 return value
}
function absolute(value: string, allowRoot = false): string {
 if (typeof value !== 'string' || !value || value.length > 4096 || value.includes('\0') || !posix.isAbsolute(value)) throw failure('远程复制路径无效')
 const result = posix.normalize(value)
 if (result === '/' && !allowRoot) throw failure('不能复制根目录或覆盖根目录')
 for (const part of result.split('/').filter(Boolean)) name(part)
 return result
}
function child(base: string, parts: string[]): string {
 if (parts.length > MAX_DEPTH) throw failure('目录层级超过 64 层')
 for (const part of parts) name(part)
 const path = posix.join(base, ...parts), relative = posix.relative(base, path)
 if (relative === '..' || relative.startsWith('../') || posix.isAbsolute(relative) || path.length > 4096) throw failure('目录路径超出传输范围')
 return path
}
function call<T>(work: (done: (error: Error | null | undefined, result: T) => void) => void): Promise<T> { return new Promise((yes, no) => work((error, value) => error ? no(error) : yes(value))) }
function operation(work: (done: (error?: Error | null) => void) => void): Promise<void> { return new Promise((yes, no) => work(error => error ? no(error) : yes())) }
const missing = (error: unknown) => [2, 'ENOENT'].includes((error as { code?: number | string })?.code ?? '')
const stat = (sftp: SFTPWrapper, path: string) => call<Stats>(done => sftp.lstat(path, done))
async function optional(sftp: SFTPWrapper, path: string) { try { return await stat(sftp, path) } catch (error) { if (missing(error)) return undefined; throw error } }
const realpath = async (sftp: SFTPWrapper, path: string) => absolute(await call<string>(done => sftp.realpath(path, done)), true)
function directory(attrs: Stats) { if (attrs.isSymbolicLink() || !attrs.isDirectory()) throw failure('仅支持普通目录，不跟随符号链接') }
function file(attrs: Stats) { if (attrs.isSymbolicLink() || !attrs.isFile()) throw failure('仅支持普通文件，不跟随符号链接') }
function size(attrs: Stats) { if (!Number.isSafeInteger(attrs.size) || attrs.size < 0) throw failure('文件大小无效'); return attrs.size }
function unchanged(current: Stats, previous: { size: number; mtime?: number }) { file(current); if (size(current) !== previous.size || previous.mtime !== undefined && current.mtime !== previous.mtime) throw failure('源文件在传输期间发生变化') }
async function checkedDirectory(sftp: SFTPWrapper, base: string, parts: string[]): Promise<string> {
 for (let length = 0; length <= parts.length; length++) {
  const path = child(base, parts.slice(0, length))
  directory(await stat(sftp, path))
  if (await realpath(sftp, path) !== path) throw failure('目录路径超出传输范围或包含符号链接')
 }
 return child(base, parts)
}
async function canonicalEntry(sftp: SFTPWrapper, value: string): Promise<string> {
 const path = absolute(value), parent = await realpath(sftp, posix.dirname(path))
 directory(await stat(sftp, parent))
 return child(parent, [name(posix.basename(path))])
}
async function plan(sftp: SFTPWrapper, base: string, signal: AbortSignal): Promise<Entry[]> {
 const entries: Entry[] = [], pending: string[][] = [[]], seen = new Set<string>()
 while (pending.length) {
  signal.throwIfAborted()
  const parts = pending.pop()!, path = await checkedDirectory(sftp, base, parts), canonical = await realpath(sftp, path)
  const relative = posix.relative(base, canonical)
  if (relative === '..' || relative.startsWith('../') || posix.isAbsolute(relative)) throw failure('目录路径超出传输范围')
  if (seen.has(canonical)) throw failure('目录包含循环路径，已停止复制')
  seen.add(canonical)
  const listing = (await call<import('ssh2').FileEntryWithStats[]>(done => sftp.readdir(path, done))).filter(entry => entry.filename !== '.' && entry.filename !== '..')
  if (entries.length + listing.length > MAX_ENTRIES) throw failure('目录超过 20000 项，请选择更小的目录')
  const names = new Set<string>()
  for (const value of listing) {
   signal.throwIfAborted()
   const filename = name(value.filename)
   if (names.has(filename)) throw failure('目录包含重复文件名称，已停止复制')
   names.add(filename)
   const next = [...parts, filename], source = child(base, next), attrs = await stat(sftp, source)
   if (attrs.isSymbolicLink()) throw failure('目录中包含符号链接，已停止复制')
   if (attrs.isDirectory()) { entries.push({ parts: next, directory: true, size: 0 }); pending.push(next) }
   else { file(attrs); entries.push({ parts: next, directory: false, size: size(attrs), mtime: attrs.mtime }) }
  }
 }
 return entries
}
function nested(parent: string, path: string) { const relative = posix.relative(parent, path); return relative === '' || relative !== '..' && !relative.startsWith('../') && !posix.isAbsolute(relative) }

/** Copies through bounded streams; completed target entries remain after failure/cancellation. */
export async function transferRemote(options: Options): Promise<void> {
 const { sourceSftp, targetSftp, signal, confirm, progress } = options
 let changed = false, commitInFlight = false, cleanupFailed = false
 let cleanup: (() => Promise<void>) | undefined
 try {
  signal.throwIfAborted()
  const rawSource = absolute(options.sourcePath), rawTarget = absolute(options.targetPath)
  // Check the selected node before realpath can resolve a symlink out of sight.
  const original = await stat(sourceSftp, rawSource)
  if (original.isSymbolicLink()) throw failure('仅支持普通文件和目录，不跟随符号链接')
  if (!original.isDirectory()) file(original)
  const source = await canonicalEntry(sourceSftp, rawSource), target = await canonicalEntry(targetSftp, rawTarget)
  const sourceAttrs = await stat(sourceSftp, source), isDirectory = sourceAttrs.isDirectory()
  if (isDirectory) { directory(sourceAttrs); if (await realpath(sourceSftp, source) !== source) throw failure('源目录路径发生变化') } else file(sourceAttrs)
  if ((options.sameServer || sourceSftp === targetSftp) && (source === target || isDirectory && (nested(source, target) || nested(target, source)))) throw failure('不能复制到相同位置或相互包含的目录')
  const entries = isDirectory ? await plan(sourceSftp, source, signal) : [{ parts: [], directory: false, size: size(sourceAttrs), mtime: sourceAttrs.mtime }]
  const total = entries.reduce((sum, entry) => { const value = sum + entry.size; if (!Number.isSafeInteger(value)) throw failure('总文件大小超过支持范围'); return value }, 0)
  let done = 0
  progress(0, total)
  signal.throwIfAborted()
  if (isDirectory) {
   const existing = await optional(targetSftp, target)
   if (existing) { directory(existing); if (!await confirm('合并远程目录？', target + '\n将复制所选目录中的文件，已有同名文件仍需确认覆盖。')) throw new DirectoryTransferError('已取消远程复制', false, true) }
   else { signal.throwIfAborted(); commitInFlight = true; await operation(cb => targetSftp.mkdir(target, { mode: 0o700 }, cb)); changed = true; commitInFlight = false }
   signal.throwIfAborted()
   for (const entry of entries.filter(value => value.directory).sort((a, b) => a.parts.length - b.parts.length)) {
    signal.throwIfAborted()
    await checkedDirectory(targetSftp, target, entry.parts.slice(0, -1))
    const path = child(target, entry.parts), current = await optional(targetSftp, path)
    if (current) directory(current)
    else { signal.throwIfAborted(); commitInFlight = true; await operation(cb => targetSftp.mkdir(path, { mode: 0o700 }, cb)); changed = true; commitInFlight = false }
   }
  }
  for (const entry of entries.filter(value => !value.directory)) {
   signal.throwIfAborted()
   const sourceFile = child(source, entry.parts), targetFile = child(target, entry.parts), parents = entry.parts.slice(0, -1)
   await checkedDirectory(sourceSftp, isDirectory ? source : posix.dirname(source), isDirectory ? parents : [])
   unchanged(await stat(sourceSftp, sourceFile), entry)
   await checkedDirectory(targetSftp, isDirectory ? target : posix.dirname(target), isDirectory ? parents : [])
   const previous = await optional(targetSftp, targetFile)
   if (previous) {
    file(previous)
    if (!await confirm('覆盖远程文件？', targetFile)) throw new DirectoryTransferError('已取消远程复制', changed, true)
    if (typeof targetSftp.ext_openssh_rename !== 'function') throw failure('服务器不支持安全覆盖，原文件未被覆盖')
   }
   signal.throwIfAborted()
   const partial = posix.join(posix.dirname(targetFile), '.termdesk-' + randomUUID() + '.part')
   let transferred = 0
   const meter = new Transform({ transform(chunk: Buffer, _encoding, next) {
    try { transferred += chunk.length; if (transferred > entry.size) throw failure('源文件在传输期间发生变化'); done += chunk.length; progress(done, total); next(null, chunk) } catch (error) { next(error instanceof Error ? error : failure('传输进度更新失败')) }
   } })
   const reader = sourceSftp.createReadStream(sourceFile)
   let writer: ReturnType<SFTPWrapper['createWriteStream']>
   try { writer = targetSftp.createWriteStream(partial, { flags: 'wx', mode: 0o600 }) } catch (error) { reader.destroy(); throw error }
   writer.once('open', () => { cleanup = () => operation(cb => targetSftp.unlink(partial, cb)) })
   await pipeline(reader, meter, writer, { signal })
   signal.throwIfAborted()
   if (transferred !== entry.size) throw failure('源文件在传输期间发生变化')
   unchanged(await stat(sourceSftp, sourceFile), entry)
   await checkedDirectory(targetSftp, isDirectory ? target : posix.dirname(target), isDirectory ? parents : [])
   const current = await optional(targetSftp, targetFile)
   if (previous) {
    if (!current || current.isSymbolicLink() || !current.isFile() || current.size !== previous.size || current.mtime !== previous.mtime) throw failure('目标已变化，原文件未被覆盖')
    signal.throwIfAborted(); commitInFlight = true
    try { await operation(cb => targetSftp.ext_openssh_rename(partial, targetFile, cb)) } catch (error) { if ((error as { code?: number })?.code === 8) { commitInFlight = false; throw failure('服务器不支持安全覆盖，原文件未被覆盖') } throw error }
   } else {
    if (current) throw failure('目标已变化，原文件未被覆盖')
    signal.throwIfAborted(); commitInFlight = true; await operation(cb => targetSftp.rename(partial, targetFile, cb))
   }
   cleanup = undefined; changed = true; commitInFlight = false
  }
  signal.throwIfAborted(); progress(done, total)
 } catch (error) {
  if (cleanup) try { await cleanup() } catch (cleanupError) { if (!missing(cleanupError)) cleanupFailed = true }
  const cancelled = signal.aborted || error instanceof DirectoryTransferError && error.cancelled
  const partial = changed || commitInFlight || error instanceof DirectoryTransferError && error.partial
  const message = error instanceof DirectoryTransferError ? error.message : cancelled ? '已取消远程复制' : '远程复制失败，请检查两端连接、权限和目标路径'
  throw new DirectoryTransferError(message + (partial ? '；部分文件或目录可能已完成，请检查目标目录' : '') + (cleanupFailed ? '；本次临时文件可能残留' : ''), partial, cancelled, cleanupFailed)
 }
}
