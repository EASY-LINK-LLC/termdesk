import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import files from '../prototypes/rdp/files-channel.cjs'

it('discards a pipelined upload when one block fails, even if later acknowledgements arrive', async () => {
  const localDir = await mkdtemp(join(tmpdir(), 'termdesk-upload-'))
  const share = randomUUID()
  const appends = []
  const operations = []
  const progress = []
  const name = 'sample.bin'
  const source = randomBytes(9 * 8192)
  let receivedBatch, refilled
  const ready = new Promise(resolve => { receivedBatch = resolve })
  const windowGrew = new Promise(resolve => { refilled = resolve })
  function reply(request, value) {
    channel.observe(Buffer.from(JSON.stringify({id: request.id, share, value})).toString('base64'))
  }
  const channel = files.createFileChannel(({packet}) => {
    const request = JSON.parse(Buffer.from(packet, 'base64'))
    operations.push(request.op)
    if (request.op === 'append') {
      appends.push(request)
      if (appends.length === 6) receivedBatch()
      if (appends.length === 8) refilled()
    } else {
      const value = request.op === 'list' ? [] : request.op === 'write' ? 0 : true
      queueMicrotask(() => reply(request, value))
    }
    return true
  }, () => true)
  try {
    await writeFile(join(localDir, name), source)
    await channel.list('/')
    const upload = channel.copy({direction: 'upload', names: [name], localDir, remoteDir: '/',
      onProgress: (_, done) => progress.push(done)})
    await ready
    expect(Buffer.concat(appends.map(request => Buffer.from(request.data, 'base64')))).toEqual(source.subarray(0, 6 * 8192))
    expect(progress).toEqual([0])
    reply(appends[0], true)
    await windowGrew
    expect(Buffer.concat(appends.map(request => Buffer.from(request.data, 'base64'))).equals(source.subarray(0, 8 * 8192))).toBe(true)
    reply(appends[1], {error: '磁盘空间不足'})
    await expect(upload).rejects.toThrow('磁盘空间不足')
    for (const request of appends.slice(2)) reply(request, true)
    await Promise.resolve()
    expect(progress).toEqual([0, 8192])
    expect(operations.at(-1)).toBe('cancel')
    expect(operations).not.toContain('finish')
  } finally {
    channel.cancel()
    await rm(localDir, {recursive: true, force: true})
  }
})

it.each(['resume', 'cancel'])('respects a full helper pipe and can %s before a remote acknowledgement', async action => {
  const localDir = await mkdtemp(join(tmpdir(), 'termdesk-upload-pipe-'))
  const controller = new AbortController()
  const source = randomBytes(128 * 1024 + 7)
  const share = randomUUID(), blocks = [], operations = []
  let release, blocked
  const gate = new Promise(resolve => { release = resolve })
  const waiting = new Promise(resolve => { blocked = resolve })
  const channel = files.createFileChannel(({packet}) => {
    const req = JSON.parse(Buffer.from(packet, 'base64'))
    operations.push(req.op)
    if (req.op === 'append') blocks.push(Buffer.from(req.data, 'base64'))
    const value = req.op === 'list' ? [] : req.op === 'write' ? 0 : true
    queueMicrotask(() => channel.observe(Buffer.from(JSON.stringify({id:req.id, share, value})).toString('base64')))
    return true
  }, () => true, () => {
    if (blocks.length === 1) { blocked(); return gate }
  })
  try {
    await writeFile(join(localDir, 'sample'), source)
    await channel.list('/')
    const upload = channel.copy({direction:'upload', names:['sample'], localDir, remoteDir:'/', signal:controller.signal})
    await waiting
    expect(blocks).toHaveLength(1)
    if (action === 'cancel') {
      controller.abort()
      await expect(upload).rejects.toThrow()
      expect(operations.at(-1)).toBe('cancel')
      expect(operations).not.toContain('finish')
    } else {
      release()
      await upload
      expect(Buffer.concat(blocks).equals(source)).toBe(true)
      expect(operations.at(-1)).toBe('finish')
    }
  } finally {
    release()
    channel.cancel()
    await rm(localDir, {recursive:true, force:true})
  }
})
