'use strict'

// ActiveX can discard its DirectX surface on any HWND region change. Give
// Chromium its own owned window and shape only that window, in parent DIPs.
function createControlsWindow(parent, allowed) {
  const contents = parent.webContents
  let popup = null, owner = null, shape = '', position = null, disposed = false, modal = false
  const deny = () => ({ action: 'deny' })
  contents.setWindowOpenHandler(({ url, frameName, features, postBody }) => {
    if (disposed || popup || url !== 'about:blank' || frameName !== 'termdesk-rdp-controls' ||
        features || postBody || !allowed()) return deny()
    return { action: 'allow', overrideBrowserWindowOptions: {
      parent, ...parent.getContentBounds(), show: false, frame: false, transparent: true,
      backgroundColor: '#00000000', hasShadow: false, skipTaskbar: true, focusable: false,
      resizable: false, movable: false, minimizable: false, maximizable: false, fullscreenable: false,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
    } }
  })
  function created(child) {
    if (disposed || popup || !allowed()) { child.destroy(); return }
    popup = child
    child.setMenu(null)
    child.webContents.setWindowOpenHandler(deny)
    child.webContents.on('will-navigate', event => event.preventDefault())
    child.once('closed', () => { if (popup === child) { popup = null; owner = null; modal = false; shape = ''; position = null } })
  }
  contents.on('did-create-window', created)
  function hide(id) {
    if (id && id !== owner) return
    if (popup && !popup.isDestroyed()) {
      if (popup.isVisible()) popup.hide()
      if (modal) popup.setFocusable(false)
    }
    modal = false
    position = null
    owner = null
  }
  function update(session, scale = 1) {
    if (!popup || popup.isDestroyed()) return
    const bounds = parent.getContentBounds()
    // A modal receives keyboard focus but only its actual controls belong
    // to this HWND. A full-client shape would cover the remote cursor too.
    const boxes = session.controls
    if (!boxes?.length || !allowed() || !parent.isVisible() || parent.isMinimized()) { hide(); return }
    // The region belongs to the HWND. Moving or hiding the same popup does
    // not change its local hit area. Recalculate on size or DPI changes.
    const key = JSON.stringify([bounds.width, bounds.height, scale, boxes])
    const focus = Boolean(session.modal)
    if (shape === key && owner === session.id && modal === focus && position?.x === bounds.x &&
        position.y === bounds.y && popup.isVisible()) return
    const current = popup.getBounds()
    if (Object.keys(bounds).some(k => current[k] !== bounds[k])) popup.setBounds(bounds)
    position = bounds
    if (shape !== key) {
      popup.setShape(boxes)
      shape = key
    }
    const wasFocused = modal && popup.isFocused()
    if (modal !== focus) popup.setFocusable(focus)
    if (focus && !modal && (parent.isFocused() || session.desktopFocused)) popup.show()
    else if (!popup.isVisible()) popup.showInactive()
    if (wasFocused && !focus) parent.focus()
    modal = focus
    owner = session.id
  }
  function dispose() {
    disposed = true
    contents.removeListener('did-create-window', created)
    if (!contents.isDestroyed()) contents.setWindowOpenHandler(deny)
    if (popup && !popup.isDestroyed()) popup.destroy()
  }
  return { update, hide, dispose }
}
module.exports = { createControlsWindow }
