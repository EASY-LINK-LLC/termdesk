import { afterEach, describe, expect, it, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import type { Client } from 'ssh2'
import { hostSystemKey, isHostSystemId, parseHostSystem } from '../src/shared/hostSystem'
import { readRemoteSystem } from '../src/main/remoteSystem'
import type { SshEvent } from '../src/shared/ssh'

const mocks = vi.hoisted(() => ({ clients: [] as any[] }))
vi.mock('ssh2', async importOriginal => {
  const actual = await importOriginal<typeof import('ssh2')>()
  const { EventEmitter } = await import('node:events')
  class Channel extends EventEmitter {
    stderr = new EventEmitter()
    destroy = vi.fn(() => this.emit('close'))
    setWindow = vi.fn()
    write = vi.fn((_data: string, done: () => void) => done())
  }
  class MockClient extends EventEmitter {
    channel = new Channel()
    probe = new Channel()
    exec = vi.fn((_command: string, callback: (...args: any[]) => void) => callback(null, this.probe))
    constructor() { super(); mocks.clients.push(this) }
    connect(options: any) { queueMicrotask(() => options.hostVerifier(Buffer.from('test-only-host-key'), (ok: boolean) => { if (ok) this.emit('ready') })); return this }
    shell(_options: unknown, callback: (...args: any[]) => void) { callback(null, this.channel) }
    destroy = vi.fn(() => this.emit('close'))
    end = vi.fn(() => this.emit('close'))
  }
  return { ...actual, Client: MockClient, default: { ...actual, Client: MockClient } }
})
import { SshSessions } from '../src/main/ssh'

class ProbeChannel extends EventEmitter {
  stderr = new EventEmitter()
  destroy = vi.fn(() => this.emit('close'))
}
function reader() {
  const channel = new ProbeChannel(), controller = new AbortController()
  const exec = vi.fn((_command: string, callback: (...args: any[]) => void) => callback(null, channel))
  return { channel, controller, exec, result: readRemoteSystem({ exec } as unknown as Pick<Client, 'exec'>, controller.signal) }
}
function release(channel: EventEmitter, value: string, code = 0) { channel.emit('data', Buffer.from(value + '\n__TERMDESK_UNAME__\nLinux\n')); channel.emit('close', code) }
afterEach(() => { mocks.clients = []; vi.useRealTimers() })

describe('OS release parsing without evaluation', () => {
  it.each([
    ['ID=debian', 'debian'], ['ID="ubuntu"', 'ubuntu'], ["ID='rocky'", 'rocky'], ['ID=almalinux', 'alma'], ['ID=centos', 'centos'],
    ['NAME="Debian GNU/Linux"\nVERSION_ID="12"\nID=debian', 'debian'],
    ['ID=linuxmint\nID_LIKE="ubuntu debian"', 'ubuntu'], ['ID=custom\nID_LIKE="rhel centos fedora"', 'centos'],
    ['ID=custom\nID_LIKE="debian"', 'debian'], ['ID=arch', 'linux']
  ])('recognizes %s', (text, system) => expect(parseHostSystem(text, 'Linux')).toBe(system))
  it('ignores names, malformed values and shell expressions instead of evaluating them', () => {
    expect(parseHostSystem('NAME="Debian GNU/Linux"')).toBeUndefined()
    expect(parseHostSystem('ID="debian" trailing\nID_LIKE="ubuntu')).toBeUndefined()
    expect(parseHostSystem('ID=$(echo debian)\nID_LIKE="$(echo ubuntu)"')).toBeUndefined()
    expect(parseHostSystem('ID="debian$(anything)"')).toBeUndefined()
    expect(parseHostSystem('ID=unknown', 'Darwin')).toBeUndefined()
    expect(isHostSystemId('__proto__')).toBe(false)
  })
  it('normalizes endpoint identity without coupling it to the account', () => {
    expect(hostSystemKey({ address: ' EXAMPLE.COM. ', port: 22 })).toBe(hostSystemKey({ address: 'example.com', port: 22 }))
    expect(hostSystemKey({ address: '[2001:DB8::1]', port: 22 })).toBe(hostSystemKey({ address: '2001:db8::1', port: 22 }))
    expect(hostSystemKey({ address: 'example.com', port: 2222 })).not.toBe(hostSystemKey({ address: 'example.com', port: 22 }))
  })
})

describe('bounded independent remote read', () => {
  it('uses fixed read-only paths and parses chunked output without a PTY', async () => {
    const probe = reader()
    expect(probe.exec.mock.calls[0][0]).toContain('/etc/os-release')
    expect(probe.exec.mock.calls[0][0]).toContain('/usr/lib/os-release')
    probe.channel.emit('data', Buffer.from('ID="deb'))
    release(probe.channel, 'ian"')
    await expect(probe.result).resolves.toBe('debian')
  })
  it('silently skips rejected exec and nonzero command exits', async () => {
    const rejected = { exec: vi.fn((_command, callback) => callback(new Error('exec prohibited'))) }
    await expect(readRemoteSystem(rejected as unknown as Pick<Client, 'exec'>, new AbortController().signal)).resolves.toBeUndefined()
    const probe = reader(); release(probe.channel, 'ID=debian', 1)
    await expect(probe.result).resolves.toBeUndefined()
  })
  it('bounds combined stdout and stderr instead of retaining arbitrary remote output', async () => {
    const probe = reader()
    probe.channel.stderr.emit('data', Buffer.alloc(16385))
    await expect(probe.result).resolves.toBeUndefined()
    expect(probe.channel.destroy).toHaveBeenCalledOnce()
  })
  it('cancels a slow command and rejects late data', async () => {
    vi.useFakeTimers()
    const probe = reader()
    await vi.advanceTimersByTimeAsync(5000)
    await expect(probe.result).resolves.toBeUndefined()
    release(probe.channel, 'ID=debian')
    expect(probe.channel.destroy).toHaveBeenCalledOnce()
  })
  it('aborts before opening a channel and closes a channel accepted after cancellation', async () => {
    const controller = new AbortController(), exec = vi.fn()
    controller.abort()
    await expect(readRemoteSystem({ exec } as unknown as Pick<Client, 'exec'>, controller.signal)).resolves.toBeUndefined()
    expect(exec).not.toHaveBeenCalled()
    const lateController = new AbortController(), channel = new ProbeChannel()
    let accept!: (...args: any[]) => void
    const pending = readRemoteSystem({ exec: (_command: string, callback: (...args: any[]) => void) => { accept = callback } } as unknown as Pick<Client, 'exec'>, lateController.signal)
    lateController.abort(); accept(null, channel)
    await expect(pending).resolves.toBeUndefined()
    expect(channel.destroy).toHaveBeenCalledOnce()
  })
})

describe('system detection follows successful SSH sessions', () => {
  const host = { id: 'test', name: 'memory-only', address: 'example.invalid', port: 22, username: 'test', group: '', tags: [], auth: 'password' as const, favorite: false, note: '' }
  it.each(['terminal', 'sftp'] as const)('detects once for %s without writing the interactive channel', async mode => {
    const events: SshEvent[] = [], sessions = new SshSessions(event => events.push(event), async () => true), id = sessions.create(host, mode)
    sessions.connect(id, { password: 'test-only' })
    await vi.waitFor(() => expect(mocks.clients[0].exec).toHaveBeenCalledOnce())
    const client = mocks.clients[0]
    expect(events.some(event => event.type === 'state' && event.state === 'connected')).toBe(true)
    expect(client.channel.write).not.toHaveBeenCalled()
    release(client.probe, 'ID=debian')
    await vi.waitFor(() => expect(events).toContainEqual({ id, type: 'system', system: 'debian' }))
    if (mode === 'sftp') { client.emit('ready'); expect(client.exec).toHaveBeenCalledOnce() }
    sessions.closeAll()
  })
  it('does not detect rejected authentication or publish after session close', async () => {
    const deniedEvents: SshEvent[] = [], denied = new SshSessions(event => deniedEvents.push(event), async () => false), deniedId = denied.create(host)
    denied.connect(deniedId, {})
    await vi.waitFor(() => expect(deniedEvents.some(event => event.type === 'state' && event.state === 'error')).toBe(true))
    expect(mocks.clients[0].exec).not.toHaveBeenCalled(); denied.closeAll()
    const events: SshEvent[] = [], sessions = new SshSessions(event => events.push(event), async () => true), id = sessions.create(host)
    sessions.connect(id, {})
    await vi.waitFor(() => expect(mocks.clients[1].exec).toHaveBeenCalledOnce())
    const client = mocks.clients[1]
    sessions.close(id); release(client.probe, 'ID=debian')
    await Promise.resolve()
    expect(events.some(event => event.type === 'system')).toBe(false)
    expect(client.probe.destroy).toHaveBeenCalledOnce()
  })
})
