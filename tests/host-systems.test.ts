import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HostSystems } from '../src/main/hostSystems'
import { hostSystemKey } from '../src/shared/hostSystem'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))) })
async function fixture() { const root = await mkdtemp(join(tmpdir(), 'termdesk-systems-')); roots.push(root); return { root, file: join(root, 'systems.json') } }
const host = { address: 'debian.example', port: 22 }

describe('detected host system persistence', () => {
  it('starts empty, serializes concurrent detections and survives reopening without host/tag writes', async () => {
    const { file } = await fixture(), updates: unknown[] = [], store = new HostSystems(file, value => updates.push(value))
    expect((await store.list()).systems).toEqual({})
    await Promise.all([store.remember(host, 'debian'), store.remember({ address: 'rocky.example', port: 2222 }, 'rocky')])
    expect(updates).toHaveLength(2)
    const result = await new HostSystems(file).list()
    expect(result.systems[hostSystemKey(host)]).toBe('debian')
    expect(result.systems[hostSystemKey({ address: 'rocky.example', port: 2222 })]).toBe('rocky')
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ version: 1, systems: result.systems })
  })

  it('refreshes an endpoint, keeps ports separate and does not publish duplicate detections', async () => {
    const { file } = await fixture(), updates: unknown[] = [], store = new HostSystems(file, value => updates.push(value))
    await store.remember(host, 'debian')
    await store.remember({ address: 'DEBIAN.EXAMPLE.', port: 22 }, 'debian')
    await store.remember({ ...host, port: 2222 }, 'ubuntu')
    await store.remember(host, 'centos')
    const result = await store.list()
    expect(result.revision).toBe(3)
    expect(updates).toHaveLength(3)
    expect(result.systems[hostSystemKey(host)]).toBe('centos')
    expect(result.systems[hostSystemKey({ ...host, port: 2222 })]).toBe('ubuntu')
    result.systems[hostSystemKey(host)] = 'linux'
    expect((await store.list()).systems[hostSystemKey(host)]).toBe('centos')
  })

  it.each(['{"version":2,"systems":{}}', '{"version":1,"systems":{"host":"injected"}}', 'broken'])('preserves invalid stored metadata rather than overwriting it', async raw => {
    const { file } = await fixture()
    await writeFile(file, raw)
    const store = new HostSystems(file)
    await expect(store.list()).rejects.toThrow('已保留原文件')
    await expect(store.remember(host, 'debian')).rejects.toThrow('已保留原文件')
    expect(await readFile(file, 'utf8')).toBe(raw)
  })

  it('keeps the previous record after a failed atomic replacement and permits retry', async () => {
    const { root, file } = await fixture(), store = new HostSystems(file)
    await store.remember(host, 'debian')
    await rm(file)
    await mkdir(file)
    await expect(store.remember(host, 'ubuntu')).rejects.toThrow()
    expect((await store.list()).systems[hostSystemKey(host)]).toBe('debian')
    await rm(file, { recursive: true })
    await store.remember(host, 'ubuntu')
    await store.whenIdle()
    expect((await new HostSystems(file).list()).systems[hostSystemKey(host)]).toBe('ubuntu')
    expect(await readdir(root)).toEqual(['systems.json'])
  })
})
