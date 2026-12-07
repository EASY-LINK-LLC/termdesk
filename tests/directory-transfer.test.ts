import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createReadStream, createWriteStream } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, posix, relative, sep } from 'node:path'
import { Readable } from 'node:stream'
import type { SFTPWrapper } from 'ssh2'
import { DirectoryTransferError, transferDirectory } from '../src/main/directoryTransfer'

let folder: string, local: string, remote: string
let sftp: SFTPWrapper
let closes: ReturnType<typeof vi.fn>
const remoteFile = (path: string) => join(remote, posix.normalize('/' + path))
const respond = (promise: Promise<unknown>, callback: (error?: unknown, result?: unknown) => void) => {
  void promise.then(value => callback(undefined, value)).catch(error => {
    if (error.code === 'ENOENT') error.code = 2
    callback(error)
  })
}
async function attributes(path: string) {
  const value = await lstat(remoteFile(path))
  return { size: value.size, mtime: Math.floor(value.mtimeMs / 1000), atime: Math.floor(value.atimeMs / 1000), mode: value.mode, uid: value.uid, gid: value.gid,
    isDirectory: () => value.isDirectory(), isFile: () => value.isFile(), isSymbolicLink: () => value.isSymbolicLink() }
}
async function allNames(root: string, prefix = ''): Promise<string[]> {
  const result: string[] = []
  for (const name of await readdir(join(root, prefix))) {
    const path = prefix ? prefix + '/' + name : name
    result.push(path)
    if ((await lstat(join(root, path))).isDirectory()) result.push(...await allNames(root, path))
  }
  return result
}
const create = (direction: 'upload' | 'download', options: { confirm?: (message: string, detail: string) => Promise<boolean>; signal?: AbortSignal; progress?: (done: number, total: number) => void } = {}) => transferDirectory({
  direction, localPath: join(local, 'tree'), remotePath: '/tree', sftp,
  confirm: options.confirm || (async () => true), signal: options.signal || new AbortController().signal, progress: options.progress || (() => {})
})

beforeEach(async () => {
  folder = await realpath(await mkdtemp(join(tmpdir(), 'termdesk-directory-test-')))
  local = join(folder, 'local'); remote = join(folder, 'remote')
  await mkdir(local); await mkdir(remote)
  closes = vi.fn()
  sftp = {
    lstat: (path: string, callback: any) => respond(attributes(path), callback),
    stat: (path: string, callback: any) => respond(attributes(path), callback),
    realpath: (path: string, callback: any) => respond(realpath(remoteFile(path)).then(value => '/' + relative(remote, value).split(sep).join('/')), callback),
    readdir: (path: string, callback: any) => respond(readdir(remoteFile(path)).then(names => Promise.all(names.map(async filename => ({ filename, attrs: await attributes(posix.join(path, filename)) })))), callback),
    mkdir: (path: string, attrsOrCallback: any, callback?: any) => respond(mkdir(remoteFile(path), { mode: typeof attrsOrCallback === 'object' ? attrsOrCallback.mode : 0o700 }), callback || attrsOrCallback),
    rename: (source: string, target: string, callback: any) => respond(lstat(remoteFile(target)).then(() => { throw new Error('target exists') }, error => { if (error.code === 'ENOENT') return rename(remoteFile(source), remoteFile(target)); throw error }), callback),
    ext_openssh_rename: (source: string, target: string, callback: any) => respond(rename(remoteFile(source), remoteFile(target)), callback),
    unlink: (path: string, callback: any) => respond(unlink(remoteFile(path)), callback),
    createReadStream: (path: string) => createReadStream(remoteFile(path)),
    createWriteStream: (path: string, options: any) => createWriteStream(remoteFile(path), options),
    end: closes,
  } as unknown as SFTPWrapper
})
afterEach(async () => { await rm(folder, { recursive: true, force: true }) })

describe('directory transfer without network', () => {
  it.each(['upload', 'download'] as const)('copies a multi-level %s tree and reports aggregate byte progress', async direction => {
    const source = direction === 'upload' ? local : remote
    const target = direction === 'upload' ? remote : local
    await mkdir(join(source, 'tree', 'nested', '空目录'), { recursive: true })
    const binary = Buffer.from([0, 255, 3, 0, ...Buffer.from('中文 binary 内容')])
    await writeFile(join(source, 'tree', 'nested', '数据.bin'), binary)
    await writeFile(join(source, 'tree', 'readme.txt'), 'hello tree')
    const progress: [number, number][] = []
    await create(direction, { progress: (done, total) => progress.push([done, total]) })
    expect(await readFile(join(target, 'tree', 'nested', '数据.bin'))).toEqual(binary)
    expect(await readFile(join(target, 'tree', 'readme.txt'), 'utf8')).toBe('hello tree')
    expect((await lstat(join(target, 'tree', 'nested', '空目录'))).isDirectory()).toBe(true)
    const total = binary.length + Buffer.byteLength('hello tree')
    expect(progress.at(-1)).toEqual([total, total])
    expect(progress.every(([done, size]) => size === total && done >= 0 && done <= size)).toBe(true)
    expect(progress.every(([done], index) => index === 0 || done >= progress[index - 1][0])).toBe(true)
    expect((await allNames(target)).some(name => name.endsWith('.part'))).toBe(false)
    expect(closes).not.toHaveBeenCalled()
  })

  it.each(['upload', 'download'] as const)('rejects a %s source symlink before creating the target tree', async direction => {
    const source = direction === 'upload' ? local : remote
    const target = direction === 'upload' ? remote : local
    await mkdir(join(source, 'tree'))
    await writeFile(join(source, 'tree', 'a-good.txt'), 'safe')
    await writeFile(join(source, 'outside.txt'), 'do not follow')
    await symlink(join(source, 'outside.txt'), join(source, 'tree', 'z-link'))
    await expect(create(direction)).rejects.toBeInstanceOf(DirectoryTransferError)
    await expect(lstat(join(target, 'tree'))).rejects.toThrow()
  })

  it.each(['../escape', 'a/b', 'a\\b', 'bad\0name'])('rejects malicious remote entry %j before creating local directories', async filename => {
    await mkdir(join(remote, 'tree'))
    ;(sftp as any).readdir = (_path: string, callback: any) => callback(undefined, [{ filename, attrs: { size: 1, mode: 0o100600, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false } }])
    await expect(create('download')).rejects.toBeInstanceOf(DirectoryTransferError)
    expect(await readdir(local)).toEqual([])
  })

  it('rejects case-colliding remote names before creating a Windows download target', async () => {
    await mkdir(join(remote, 'tree')); await writeFile(join(remote, 'tree', 'Readme.txt'), 'keep both names distinct')
    ;(sftp as any).readdir = (_path: string, callback: any) => callback(undefined, [{ filename: 'Readme.txt' }, { filename: 'README.TXT' }])
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' })
    try { await expect(create('download')).rejects.toThrow('重复文件名称') } finally { Object.defineProperty(process, 'platform', descriptor) }
    expect(await readdir(local)).toEqual([])
  })

  it.each(['NUL.txt', 'file:stream', 'trailing.', 'COM1'])('rejects Windows-only invalid download name %j during planning', async filename => {
    await mkdir(join(remote, 'tree'))
    ;(sftp as any).readdir = (_path: string, callback: any) => callback(undefined, [{ filename }])
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' })
    try { await expect(create('download')).rejects.toThrow('不适用于 Windows') } finally { Object.defineProperty(process, 'platform', descriptor) }
    expect(await readdir(local)).toEqual([])
  })

  it('merges a Windows download into an existing directory whose case differs', async context => {
    await mkdir(join(local, 'Tree')); await writeFile(join(local, 'Tree', 'keep.txt'), 'keep')
    if (!await lstat(join(local, 'tree')).catch(() => undefined)) { context.skip(); return }
    await mkdir(join(remote, 'tree')); await writeFile(join(remote, 'tree', 'download.txt'), 'download')
    const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')!
    Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' })
    try { await create('download') } finally { Object.defineProperty(process, 'platform', descriptor) }
    expect(await readFile(join(local, 'Tree', 'download.txt'), 'utf8')).toBe('download')
    expect(await readFile(join(local, 'Tree', 'keep.txt'), 'utf8')).toBe('keep')
  })

  it.each(['upload', 'download'] as const)('cancels a %s merge before touching existing target content', async direction => {
    await mkdir(join(local, 'tree')); await mkdir(join(remote, 'tree'))
    await writeFile(join(local, 'tree', 'local.txt'), 'local')
    await writeFile(join(remote, 'tree', 'remote.txt'), 'remote')
    const confirm = vi.fn(async () => false)
    await expect(create(direction, { confirm })).rejects.toMatchObject({ cancelled: true })
    expect(confirm).toHaveBeenCalledTimes(1)
    expect(await readdir(join(local, 'tree'))).toEqual(['local.txt'])
    expect(await readdir(join(remote, 'tree'))).toEqual(['remote.txt'])
  })

  it.each(['upload', 'download'] as const)('preserves a %s target file when overwrite is declined and can overwrite after approval', async direction => {
    await mkdir(join(local, 'tree')); await mkdir(join(remote, 'tree'))
    await writeFile(join(local, 'tree', 'same.bin'), 'local bytes')
    await writeFile(join(remote, 'tree', 'same.bin'), 'remote bytes')
    let prompts = 0
    await expect(create(direction, { confirm: async () => ++prompts === 1 })).rejects.toMatchObject({ cancelled: true })
    expect(await readFile(join(local, 'tree', 'same.bin'), 'utf8')).toBe('local bytes')
    expect(await readFile(join(remote, 'tree', 'same.bin'), 'utf8')).toBe('remote bytes')
    await create(direction)
    expect(await readFile(join(direction === 'upload' ? remote : local, 'tree', 'same.bin'), 'utf8')).toBe(direction === 'upload' ? 'local bytes' : 'remote bytes')
    expect((await allNames(local)).some(name => name.endsWith('.part'))).toBe(false)
    expect((await allNames(remote)).some(name => name.endsWith('.part'))).toBe(false)
  })

  it('preserves the old remote file when atomic overwrite is unsupported', async () => {
    await mkdir(join(local, 'tree')); await mkdir(join(remote, 'tree'))
    await writeFile(join(local, 'tree', 'same.bin'), 'new')
    await writeFile(join(remote, 'tree', 'same.bin'), 'old')
    ;(sftp as any).ext_openssh_rename = (_from: string, _to: string, callback: any) => callback(Object.assign(new Error('unsupported'), { code: 8 }))
    await expect(create('upload')).rejects.toBeInstanceOf(DirectoryTransferError)
    expect(await readFile(join(remote, 'tree', 'same.bin'), 'utf8')).toBe('old')
    expect((await allNames(remote)).some(name => name.endsWith('.part'))).toBe(false)
  })

  it('preserves the old remote file when the atomic rename extension is missing', async () => {
    await mkdir(join(local, 'tree')); await mkdir(join(remote, 'tree'))
    await writeFile(join(local, 'tree', 'same.bin'), 'new')
    await writeFile(join(remote, 'tree', 'same.bin'), 'old')
    delete (sftp as any).ext_openssh_rename
    const write = vi.fn((sftp as any).createWriteStream)
    ;(sftp as any).createWriteStream = write
    await expect(create('upload')).rejects.toBeInstanceOf(DirectoryTransferError)
    expect(write).not.toHaveBeenCalled()
    expect(await readFile(join(remote, 'tree', 'same.bin'), 'utf8')).toBe('old')
    expect(await readdir(join(remote, 'tree'))).toEqual(['same.bin'])
  })

  it('does not follow a pre-existing destination directory symlink', async () => {
    await mkdir(join(remote, 'tree')); await mkdir(join(remote, 'tree', 'nested'))
    await writeFile(join(remote, 'tree', 'nested', 'file.txt'), 'incoming')
    await mkdir(join(local, 'tree')); await mkdir(join(local, 'outside'))
    await writeFile(join(local, 'outside', 'keep.txt'), 'keep')
    await symlink(join(local, 'outside'), join(local, 'tree', 'nested'))
    await expect(create('download')).rejects.toBeInstanceOf(DirectoryTransferError)
    expect(await readdir(join(local, 'outside'))).toEqual(['keep.txt'])
    expect(await readFile(join(local, 'outside', 'keep.txt'), 'utf8')).toBe('keep')
  })

  it('does not follow a pre-existing remote destination directory symlink', async () => {
    await mkdir(join(local, 'tree', 'nested'), { recursive: true })
    await writeFile(join(local, 'tree', 'nested', 'file.txt'), 'incoming')
    await mkdir(join(remote, 'tree')); await mkdir(join(remote, 'outside'))
    await writeFile(join(remote, 'outside', 'keep.txt'), 'keep')
    await symlink(join(remote, 'outside'), join(remote, 'tree', 'nested'))
    await expect(create('upload')).rejects.toBeInstanceOf(DirectoryTransferError)
    expect(await readdir(join(remote, 'outside'))).toEqual(['keep.txt'])
    expect(await readFile(join(remote, 'outside', 'keep.txt'), 'utf8')).toBe('keep')
  })

  it('revalidates remote source ancestors after preflight before reading files', async () => {
    await mkdir(join(remote, 'tree', 'nested'), { recursive: true })
    await mkdir(join(remote, 'outside'))
    await writeFile(join(remote, 'tree', 'nested', 'file.txt'), 'source')
    await writeFile(join(remote, 'outside', 'file.txt'), 'secret')
    const originalReaddir = (sftp as any).readdir
    let swapped = false
    ;(sftp as any).readdir = (path: string, callback: any) => originalReaddir(path, (error: unknown, entries: unknown) => {
      if (path !== '/tree/nested' || swapped) { callback(error, entries); return }
      // The directory listing has been captured, but a different remote client
      // replaces the source directory before this transfer starts reading files.
      swapped = true
      void rename(join(remote, 'tree', 'nested'), join(remote, 'saved-nested'))
        .then(() => symlink(join(remote, 'outside'), join(remote, 'tree', 'nested')))
        .then(() => callback(error, entries), (failure: unknown) => callback(failure))
    })
    await expect(create('download')).rejects.toBeInstanceOf(DirectoryTransferError)
    await expect(lstat(join(local, 'tree', 'nested', 'file.txt'))).rejects.toThrow()
  })

  it('retains completed files and reports partial completion when a later stream fails', async () => {
    await mkdir(join(remote, 'tree'))
    await writeFile(join(remote, 'tree', 'a.txt'), 'first complete')
    await writeFile(join(remote, 'tree', 'b.txt'), 'second fails')
    const originalRead = (sftp as any).createReadStream
    ;(sftp as any).createReadStream = (path: string) => path.endsWith('/b.txt')
      ? Readable.from((async function* () { throw new Error('stream failed') })())
      : originalRead(path)
    await expect(create('download')).rejects.toMatchObject({ partial: true, cleanupFailed: false })
    expect(await readFile(join(local, 'tree', 'a.txt'), 'utf8')).toBe('first complete')
    await expect(lstat(join(local, 'tree', 'b.txt'))).rejects.toThrow()
    expect((await allNames(local)).some(name => name.endsWith('.part'))).toBe(false)
  })

  it('cancels an active stream and removes only task temporary files', async () => {
    await mkdir(join(remote, 'tree')); await mkdir(join(local, 'tree'))
    const bytes = Buffer.alloc(2 * 1024 * 1024, 19)
    await writeFile(join(remote, 'tree', 'large.bin'), bytes)
    await writeFile(join(local, 'tree', 'existing.txt'), 'keep existing')
    ;(sftp as any).createReadStream = () => Readable.from((async function* () {
      for (let offset = 0; offset < bytes.length; offset += 4096) {
        await new Promise(resolve => setTimeout(resolve, 1))
        yield bytes.subarray(offset, offset + 4096)
      }
    })())
    const controller = new AbortController()
    await expect(create('download', { signal: controller.signal, progress: done => { if (done > 0) controller.abort() } })).rejects.toMatchObject({ cancelled: true })
    expect(await readFile(join(local, 'tree', 'existing.txt'), 'utf8')).toBe('keep existing')
    expect((await allNames(local)).some(name => name.endsWith('.part'))).toBe(false)
    await expect(lstat(join(local, 'tree', 'large.bin'))).rejects.toThrow()
    expect(closes).not.toHaveBeenCalled()
  })

  it('cancels an active upload and removes only task temporary files', async () => {
    await mkdir(join(local, 'tree')); await mkdir(join(remote, 'tree'))
    await writeFile(join(local, 'tree', 'large.bin'), Buffer.alloc(2 * 1024 * 1024, 23))
    await writeFile(join(remote, 'tree', 'existing.txt'), 'keep existing')
    const controller = new AbortController()
    await expect(create('upload', { signal: controller.signal, progress: done => { if (done > 0) controller.abort() } })).rejects.toMatchObject({ cancelled: true, cleanupFailed: false })
    expect(await readFile(join(remote, 'tree', 'existing.txt'), 'utf8')).toBe('keep existing')
    expect((await allNames(remote)).some(name => name.endsWith('.part'))).toBe(false)
    await expect(lstat(join(remote, 'tree', 'large.bin'))).rejects.toThrow()
    expect(closes).not.toHaveBeenCalled()
  })

  it.each(['local', 'remote'] as const)('rejects the %s filesystem root before any reads or writes', async side => {
    await expect(transferDirectory({
      direction: 'upload', localPath: side === 'local' ? '/' : join(local, 'tree'), remotePath: side === 'remote' ? '/' : '/tree',
      sftp, signal: new AbortController().signal, confirm: async () => true, progress: () => {}
    })).rejects.toBeInstanceOf(DirectoryTransferError)
    expect(await readdir(local)).toEqual([])
    expect(await readdir(remote)).toEqual([])
  })

  it('rejects a source that is not a directory and rejects an already cancelled operation', async () => {
    await writeFile(join(local, 'tree'), 'not a directory')
    await expect(create('upload')).rejects.toBeInstanceOf(DirectoryTransferError)
    const controller = new AbortController(); controller.abort()
    await expect(create('upload', { signal: controller.signal })).rejects.toMatchObject({ cancelled: true })
    expect(await readdir(remote)).toEqual([])
  })

  it('rejects an oversized remote directory listing before writing', async () => {
    await mkdir(join(remote, 'tree'))
    ;(sftp as any).readdir = (_path: string, callback: any) => callback(undefined, Array.from({ length: 20001 }, (_, index) => ({ filename: 'file-' + index, attrs: { size: 1, isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false } })))
    await expect(create('download')).rejects.toBeInstanceOf(DirectoryTransferError)
    expect(await readdir(local)).toEqual([])
  })
})
