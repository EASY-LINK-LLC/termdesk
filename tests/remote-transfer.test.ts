import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix, relative, sep } from 'node:path'
import { Readable } from 'node:stream'
import type { SFTPWrapper } from 'ssh2'
import { DirectoryTransferError } from '../src/main/directoryTransfer'
import { transferRemote } from '../src/main/remoteTransfer'

let folder: string, source: string, target: string, sourceSftp: SFTPWrapper, targetSftp: SFTPWrapper
const reply = (promise: Promise<unknown>, callback: (error?: unknown, value?: unknown) => void) => { void promise.then(value => callback(undefined, value)).catch(error => { if (error.code === 'ENOENT') error.code = 2; callback(error) }) }
function adapter(root: string): SFTPWrapper {
 const path = (value: string) => join(root, posix.normalize('/' + value))
 async function attributes(value: string) { const attrs = await lstat(path(value)); return { size: attrs.size, mtime: Math.floor(attrs.mtimeMs / 1000), mode: attrs.mode, isDirectory: () => attrs.isDirectory(), isFile: () => attrs.isFile(), isSymbolicLink: () => attrs.isSymbolicLink() } }
 return {
  lstat: (value: string, callback: any) => reply(attributes(value), callback),
  realpath: (value: string, callback: any) => reply(realpath(path(value)).then(actual => '/' + relative(root, actual).split(sep).join('/')), callback),
  readdir: (value: string, callback: any) => reply(readdir(path(value)).then(names => Promise.all(names.map(async filename => ({ filename, attrs: await attributes(posix.join(value, filename)) })))), callback),
  mkdir: (value: string, attrs: any, callback: any) => reply(mkdir(path(value), { mode: attrs.mode }), callback),
  rename: (from: string, to: string, callback: any) => reply(lstat(path(to)).then(() => { throw new Error('target exists') }, error => { if (error.code === 'ENOENT') return rename(path(from), path(to)); throw error }), callback),
  ext_openssh_rename: (from: string, to: string, callback: any) => reply(rename(path(from), path(to)), callback),
  unlink: (value: string, callback: any) => reply(unlink(path(value)), callback),
  createReadStream: (value: string) => createReadStream(path(value), { highWaterMark: 1024 }),
  createWriteStream: (value: string, options: any) => createWriteStream(path(value), options),
 } as unknown as SFTPWrapper
}
const copy = (extra: Partial<Parameters<typeof transferRemote>[0]> = {}) => transferRemote({ sourceSftp, targetSftp, sourcePath: '/item', targetPath: '/item', signal: new AbortController().signal, confirm: async () => true, progress() {}, ...extra })
async function partials(root = target): Promise<string[]> { const names = await readdir(root), result: string[] = []; for (const name of names) { const path = join(root, name); if (name.startsWith('.termdesk-')) result.push(path); if ((await lstat(path)).isDirectory()) result.push(...await partials(path)) } return result }

beforeEach(async () => { folder = await realpath(await mkdtemp(join(tmpdir(), 'termdesk-remote-copy-'))); source = join(folder, 'source'); target = join(folder, 'target'); await mkdir(source); await mkdir(target); sourceSftp = adapter(source); targetSftp = adapter(target) })
afterEach(async () => { await rm(folder, { recursive: true, force: true }) })

describe('remote-to-remote copy without a network connection', () => {
 it('streams a binary file between distinct hosts with the same absolute path', async () => {
  const bytes = Buffer.from([0, 255, 2, ...Buffer.from('中文 binary')]), progress = vi.fn()
  await writeFile(join(source, 'item'), bytes); await copy({ progress })
  expect(await readFile(join(target, 'item'))).toEqual(bytes)
  expect(await readFile(join(source, 'item'))).toEqual(bytes)
  expect(progress).toHaveBeenLastCalledWith(bytes.length, bytes.length)
  expect(await partials()).toEqual([])
 })

 it('plans and copies a nested tree including empty directories and remote-only names', async () => {
  await mkdir(join(source, 'item', 'nested', 'empty'), { recursive: true })
  await writeFile(join(source, 'item', 'CON:remote-name'), 'remote names are not Windows paths')
  await writeFile(join(source, 'item', 'nested', '中文.bin'), Buffer.alloc(4097, 7))
  const progress = vi.fn(); await copy({ progress })
  expect(await readFile(join(target, 'item', 'nested', '中文.bin'))).toEqual(Buffer.alloc(4097, 7))
  expect(await readdir(join(target, 'item', 'nested', 'empty'))).toEqual([])
  expect(await readFile(join(target, 'item', 'CON:remote-name'), 'utf8')).toContain('remote names')
  const total = (await lstat(join(source, 'item', 'CON:remote-name'))).size + 4097
  expect(progress).toHaveBeenLastCalledWith(total, total)
 })

 it('requires directory merge and individual file overwrite confirmations', async () => {
  await mkdir(join(source, 'item')); await mkdir(join(target, 'item'))
  await writeFile(join(source, 'item', 'same'), 'new'); await writeFile(join(target, 'item', 'same'), 'old')
  await expect(copy({ confirm: async () => false })).rejects.toMatchObject({ cancelled: true, partial: false })
  expect(await readFile(join(target, 'item', 'same'), 'utf8')).toBe('old')
  let prompts = 0
  await expect(copy({ confirm: async () => ++prompts === 1 })).rejects.toMatchObject({ cancelled: true, partial: false })
  expect(prompts).toBe(2); expect(await readFile(join(target, 'item', 'same'), 'utf8')).toBe('old')
  await copy(); expect(await readFile(join(target, 'item', 'same'), 'utf8')).toBe('new')
 })

 it('keeps an existing file when safe overwrite is unavailable or refused', async () => {
  await writeFile(join(source, 'item'), 'new'); await writeFile(join(target, 'item'), 'old')
  await expect(copy({ confirm: async () => false })).rejects.toMatchObject({ cancelled: true })
  targetSftp.ext_openssh_rename = undefined as any
  await expect(copy()).rejects.toThrow('服务器不支持安全覆盖')
  expect(await readFile(join(target, 'item'), 'utf8')).toBe('old'); expect(await partials()).toEqual([])
 })

 it('cleans its partial file after stream cancellation while preserving existing content', async () => {
  await writeFile(join(source, 'item'), Buffer.alloc(8192, 8)); await writeFile(join(target, 'item'), 'original')
  const controller = new AbortController()
  await expect(copy({ signal: controller.signal, progress(done) { if (done) controller.abort() } })).rejects.toMatchObject({ cancelled: true })
  expect(await readFile(join(target, 'item'), 'utf8')).toBe('original'); expect(await partials()).toEqual([])
 })

 it('reports completed directories as partial when cancellation follows creation', async () => {
  await mkdir(join(source, 'item')); await writeFile(join(source, 'item', 'large'), Buffer.alloc(8192, 3))
  const controller = new AbortController()
  await expect(copy({ signal: controller.signal, progress(done) { if (done) controller.abort() } })).rejects.toMatchObject({ cancelled: true, partial: true })
  expect((await lstat(join(target, 'item'))).isDirectory()).toBe(true); expect(await partials()).toEqual([])
 })

 it.each(['source', 'target'])('rejects a selected %s symbolic link', async side => {
  await writeFile(join(source, 'regular'), 'source'); await writeFile(join(target, 'regular'), 'target')
  await writeFile(join(source, 'item'), 'source')
  if (side === 'source') { await unlink(join(source, 'item')); await symlink('regular', join(source, 'item')) } else await symlink('regular', join(target, 'item'))
  await expect(copy()).rejects.toThrow('符号链接')
  expect(await readFile(join(target, 'regular'), 'utf8')).toBe('target')
 })

 it('rejects nested symlinks and malicious or duplicate names before creating a target', async () => {
  await mkdir(join(source, 'item')); await writeFile(join(source, 'outside'), 'secret'); await symlink('../outside', join(source, 'item', 'link'))
  await expect(copy()).rejects.toThrow('符号链接'); expect(await readdir(target)).toEqual([])
  await unlink(join(source, 'item', 'link'))
  sourceSftp.readdir = (_path: string, callback: any) => callback(undefined, [{ filename: '../escape' }])
  await expect(copy()).rejects.toThrow('无效文件名称'); expect(await readdir(target)).toEqual([])
  await writeFile(join(source, 'item', 'same'), 'value')
  sourceSftp.readdir = (_path: string, callback: any) => callback(undefined, [{ filename: 'same' }, { filename: 'same' }])
  await expect(copy()).rejects.toThrow('重复文件名称'); expect(await readdir(target)).toEqual([])
 })

 it('rejects entry and depth limits before any target writes', async () => {
  await mkdir(join(source, 'item'))
  sourceSftp.readdir = (_path: string, callback: any) => callback(undefined, Array.from({ length: 20001 }, (_, index) => ({ filename: 'file' + index })))
  await expect(copy()).rejects.toThrow('20000'); expect(await readdir(target)).toEqual([])
  sourceSftp = adapter(source)
  await mkdir(join(source, 'item', ...Array.from({ length: 65 }, () => 'd')), { recursive: true })
  await expect(copy()).rejects.toThrow('64 层'); expect(await readdir(target)).toEqual([])
 })

 it('rejects same-server same paths and source/target ancestor overlaps', async () => {
  await mkdir(join(source, 'item', 'nested'), { recursive: true })
  await expect(copy({ targetSftp: sourceSftp, targetPath: '/item' })).rejects.toThrow('相同位置')
  await expect(copy({ targetSftp: sourceSftp, targetPath: '/item/nested/copy' })).rejects.toThrow('相互包含')
  await expect(copy({ sourcePath: '/item/nested', targetSftp: sourceSftp, targetPath: '/item' })).rejects.toThrow('相互包含')
  await mkdir(join(target, 'item'))
  await expect(copy({ sameServer: true })).rejects.toThrow('相同位置')
  await copy({ sameServer: false })
 })

 it('detects source truncation instead of committing a short result', async () => {
  await writeFile(join(source, 'item'), 'original bytes'); await writeFile(join(target, 'item'), 'keep')
  sourceSftp.createReadStream = () => Readable.from([Buffer.from('short')]) as any
  await expect(copy()).rejects.toThrow('源文件在传输期间发生变化')
  expect(await readFile(join(target, 'item'), 'utf8')).toBe('keep'); expect(await partials()).toEqual([])
 })

 it('does not delete another file when exclusive partial creation fails', async () => {
  await writeFile(join(source, 'item'), 'value')
  const existing = join(target, 'unrelated-part'); await writeFile(existing, 'keep')
  targetSftp.createWriteStream = (_path: string, options: any) => createWriteStream(existing, options) as any
  const unlinkCall = vi.spyOn(targetSftp, 'unlink')
  await expect(copy()).rejects.toBeInstanceOf(DirectoryTransferError)
  expect(await readFile(existing, 'utf8')).toBe('keep'); expect(unlinkCall).not.toHaveBeenCalled()
 })

 it('reports failed temporary cleanup without claiming an untouched target was committed', async () => {
  await writeFile(join(source, 'item'), 'long source'); sourceSftp.createReadStream = () => Readable.from([Buffer.from('short')]) as any
  targetSftp.unlink = (_path: string, callback: any) => callback(new Error('cleanup denied'))
  await expect(copy()).rejects.toMatchObject({ cleanupFailed: true, partial: false })
  expect(await partials()).toHaveLength(1)
 })
})
