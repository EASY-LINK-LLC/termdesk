import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

// Execute the actual registration block without booting Electron or accessing
// userData. The injected immediate queue represents a fresh native event turn.
const source = readFileSync(new URL('../src/main/index.ts', import.meta.url), 'utf8')
const start = source.indexOf('let quitCleanupStarted=false')
if (start < 0) throw new Error('Cannot locate the application quit registration')
const register = new Function(
  'app', 'process', 'contexts', 'clearResources', 'idleTimer', 'clearInterval',
  'cleanupTasks', 'queue', 'vault', 'snippets', 'security', 'hostSystems', 'setImmediate',
  source.slice(start),
)

class QuitEvent {
  defaultPrevented = false
  preventDefault() { this.defaultPrevented = true }
}
class TestApp extends EventEmitter {
  attempts: QuitEvent[] = []
  quit = vi.fn(() => {
    const event = new QuitEvent()
    this.attempts.push(event)
    this.emit('will-quit', event)
    if (!event.defaultPrevented) this.emit('quit')
  })
}
function deferred() {
  let resolve!: () => void, reject!: (error: Error) => void
  const promise = new Promise<void>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
async function settle() { for (let i = 0; i < 8; i++) await Promise.resolve() }
function setup(platform: string) {
  const app = new TestApp(), events: string[] = [], scheduled: (() => void)[] = []
  const contexts = new Map<number, object>(), cleanupTasks = new Set<Promise<unknown>>()
  const writes = { promise: Promise.resolve() as Promise<void> }
  const vault = { whenIdle: vi.fn(() => Promise.resolve()) }
  const snippets = { whenIdle: vi.fn(() => Promise.resolve()) }
  const security = { whenIdle: vi.fn(() => Promise.resolve()), lock: vi.fn(() => { events.push('lock') }) }
  const hostSystems = { whenIdle: vi.fn(() => Promise.resolve()) }
  const clearResources = vi.fn((_context: object) => {})
  const clearInterval = vi.fn()
  const setImmediate = vi.fn((callback: () => void) => { events.push('schedule'); scheduled.push(callback) })
  function install() {
    register(app, { platform }, contexts, clearResources, 123, clearInterval,
      cleanupTasks, writes.promise, vault, snippets, security, hostSystems, setImmediate)
  }
  function flushImmediate() { for (const callback of scheduled.splice(0)) callback() }
  return { app, events, scheduled, contexts, cleanupTasks, writes, vault, snippets, security,
    hostSystems, clearResources, clearInterval, setImmediate, install, flushImmediate }
}

describe('application quit lifecycle', () => {
  it('locks the workspace and keeps macOS running when the last window closes', async () => {
    const state = setup('darwin'); state.install()
    state.app.emit('window-all-closed')
    await settle()
    expect(state.app.quit).not.toHaveBeenCalled()
    expect(state.security.lock).toHaveBeenCalledTimes(1)
    expect(state.scheduled).toHaveLength(0)
  })

  it.each(['win32', 'linux'])('quits %s after its last window closes and automatically resumes once', async platform => {
    const state = setup(platform), finished = vi.fn(); state.install()
    state.app.on('quit', finished)
    state.app.emit('window-all-closed')
    expect(state.app.quit).toHaveBeenCalledTimes(1)
    expect(state.app.attempts[0].defaultPrevented).toBe(true)
    await settle()
    expect(finished).not.toHaveBeenCalled()
    expect(state.events).toEqual(['lock', 'schedule'])
    state.flushImmediate()
    expect(state.app.quit).toHaveBeenCalledTimes(2)
    expect(state.app.attempts[1].defaultPrevented).toBe(false)
    expect(finished).toHaveBeenCalledTimes(1)
    expect(state.security.lock).toHaveBeenCalledTimes(1)
    expect(state.vault.whenIdle).toHaveBeenCalledTimes(1)
  })

  it('waits for every cleanup and persistence queue before locking and scheduling a later quit', async () => {
    const state = setup('darwin'), priorCleanup = deferred(), windowCleanup = deferred()
    const workspace = deferred(), vault = deferred(), snippets = deferred(), security = deferred(), systems = deferred()
    const tasks = [priorCleanup, windowCleanup, workspace, vault, snippets, security, systems]
    state.cleanupTasks.add(priorCleanup.promise)
    state.contexts.set(1, { id: 'temporary-window' })
    state.clearResources.mockImplementation(() => { state.cleanupTasks.add(windowCleanup.promise) })
    state.writes.promise = workspace.promise
    state.vault.whenIdle.mockReturnValue(vault.promise)
    state.snippets.whenIdle.mockReturnValue(snippets.promise)
    state.security.whenIdle.mockReturnValue(security.promise)
    state.hostSystems.whenIdle.mockReturnValue(systems.promise)
    state.install(); state.app.quit()
    expect(state.app.attempts[0].defaultPrevented).toBe(true)
    expect(state.clearResources).toHaveBeenCalledWith(state.contexts.get(1))
    expect(state.clearInterval).toHaveBeenCalledWith(123)
    for (const task of tasks.slice(0, -1)) {
      task.resolve(); await settle()
      expect(state.security.lock).not.toHaveBeenCalled()
      expect(state.scheduled).toHaveLength(0)
      expect(state.app.quit).toHaveBeenCalledTimes(1)
    }
    systems.resolve(); await settle()
    expect(state.events).toEqual(['lock', 'schedule'])
    expect(state.app.quit).toHaveBeenCalledTimes(1)
    state.flushImmediate()
    expect(state.app.attempts.map(event => event.defaultPrevented)).toEqual([true, false])
    expect(state.clearResources).toHaveBeenCalledTimes(1)
  })

  it('continues quitting after rejected cleanup while still waiting for other pending work', async () => {
    const state = setup('win32'), cleanup = deferred(), saving = deferred()
    state.cleanupTasks.add(cleanup.promise); state.writes.promise = saving.promise
    state.install(); state.app.quit()
    cleanup.reject(new Error('synthetic cleanup failure')); await settle()
    expect(state.security.lock).not.toHaveBeenCalled()
    expect(state.app.quit).toHaveBeenCalledTimes(1)
    saving.resolve(); await settle()
    expect(state.events).toEqual(['lock', 'schedule'])
    state.flushImmediate()
    expect(state.app.attempts.map(event => event.defaultPrevented)).toEqual([true, false])
  })

  it('keeps repeated manual quit requests blocked until the deferred continuation is ready', async () => {
    const state = setup('win32'), saving = deferred()
    state.contexts.set(1, { id: 'temporary-window' }); state.writes.promise = saving.promise
    state.install(); state.app.quit()
    await settle(); state.app.quit()
    expect(state.app.attempts.map(event => event.defaultPrevented)).toEqual([true, true])
    expect(state.clearResources).toHaveBeenCalledTimes(1)
    expect(state.vault.whenIdle).toHaveBeenCalledTimes(1)
    expect(state.clearInterval).toHaveBeenCalledTimes(1)
    expect(state.security.lock).not.toHaveBeenCalled()
    saving.resolve(); await settle()
    expect(state.scheduled).toHaveLength(1)
    state.app.quit()
    expect(state.app.attempts.map(event => event.defaultPrevented)).toEqual([true, true, true])
    await settle()
    expect(state.scheduled).toHaveLength(1)
    state.flushImmediate()
    expect(state.app.attempts.map(event => event.defaultPrevented)).toEqual([true, true, true, false])
    expect(state.clearResources).toHaveBeenCalledTimes(1)
    expect(state.security.lock).toHaveBeenCalledTimes(1)
    expect(state.setImmediate).toHaveBeenCalledTimes(1)
  })
})
