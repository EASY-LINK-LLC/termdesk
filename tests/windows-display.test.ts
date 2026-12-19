import type { BrowserWindow } from 'electron'
import { EventEmitter } from 'node:events'
import { afterEach, expect, it, vi } from 'vitest'
import { configureWindowsDisplay, installLockRepaint } from '../src/main/windowsDisplay'

afterEach(() => { vi.useRealTimers() })

it.each([
  ['RDP-Tcp#12', true], ['rdp-tcp#0', true], ['Console', false], [undefined, false], ['other', false]
] as const)('selects software rendering for Windows RDP launch only (%s)', (session, remote) => {
  let features = 'ExistingFlag'
  const app = {
    commandLine: {
      getSwitchValue: () => features,
      removeSwitch: vi.fn(),
      appendSwitch: (_: string, value?: string) => { features = value ?? '' },
      appendArgument: vi.fn(), hasSwitch: vi.fn()
    },
    disableHardwareAcceleration: vi.fn()
  }
  configureWindowsDisplay(app, session)
  expect(features).toBe('ExistingFlag,RemoveRedirectionBitmap')
  expect(app.disableHardwareAcceleration).toHaveBeenCalledTimes(remote ? 1 : 0)
})

it('coalesces locked input and restore into a repaint without consuming events or reviving hidden windows', () => {
  vi.useFakeTimers()
  let locked = true, minimized = false, focused = true
  const contents = Object.assign(new EventEmitter(), { invalidate: vi.fn(), isDestroyed: () => false })
  const window = Object.assign(new EventEmitter(), {
    webContents: contents, isDestroyed: () => false, isVisible: () => true,
    isMinimized: () => minimized, isFocused: () => focused
  })
  installLockRepaint(window as unknown as BrowserWindow, () => locked)
  const event = { preventDefault: vi.fn() }
  const tick = () => vi.advanceTimersByTime(100)
  for (let i = 0; i < 10; i++) contents.emit('before-input-event', event)
  window.emit('focus')
  tick()
  expect(event.preventDefault).not.toHaveBeenCalled()
  expect(contents.invalidate).toHaveBeenCalledTimes(1)
  window.emit('restore')
  minimized = true
  tick()
  minimized = false
  window.emit('restore')
  tick()
  expect(contents.invalidate).toHaveBeenCalledTimes(2)
  focused = false
  window.emit('responsive')
  tick()
  focused = true
  contents.emit('before-input-event', event)
  locked = false
  tick()
  window.emit('focus')
  locked = true
  tick()
  window.emit('focus')
  window.emit('closed')
  tick()
  expect(contents.invalidate).toHaveBeenCalledTimes(2)
  expect(contents.listenerCount('before-input-event')).toBe(0)
})
