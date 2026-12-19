import type { App, BrowserWindow } from 'electron'

export function configureWindowsDisplay(app: Pick<App, 'commandLine' | 'disableHardwareAcceleration'>, sessionName?: string) {
  // The ActiveX child HWND needs the parent window's redirection bitmap.
  const disabled = app.commandLine.getSwitchValue('disable-features').split(',').filter(Boolean)
  if (!disabled.includes('RemoveRedirectionBitmap')) {
    disabled.push('RemoveRedirectionBitmap')
    app.commandLine.removeSwitch('disable-features')
    app.commandLine.appendSwitch('disable-features', disabled.join(','))
  }
  // Only when Electron itself starts inside RDP. On Server 2019 the lock
  // screen can keep showing an old frame until the window is minimized.
  if (/^RDP-Tcp(?:#\d+)?$/i.test(sessionName ?? '')) app.disableHardwareAcceleration()
}

// Also cover a local process that was later resumed through Remote Desktop.
// Don't change focus, send keystrokes, or reload a workspace to refresh it.
export function installLockRepaint(window: BrowserWindow, locked: () => boolean) {
  const contents = window.webContents
  let timer: ReturnType<typeof setTimeout> | undefined
  function schedule() {
    if (timer || !locked()) return
    timer = setTimeout(() => {
      timer = undefined
      if (!window.isDestroyed() && !contents.isDestroyed() && window.isVisible() &&
          !window.isMinimized() && window.isFocused() && locked()) contents.invalidate()
    }, 60)
  }
  window.on('focus', schedule)
  window.on('restore', schedule)
  window.on('responsive', schedule)
  contents.on('before-input-event', schedule)
  window.once('closed', () => {
    clearTimeout(timer)
    window.removeListener('focus', schedule)
    window.removeListener('restore', schedule)
    window.removeListener('responsive', schedule)
    contents.removeListener('before-input-event', schedule)
  })
}
