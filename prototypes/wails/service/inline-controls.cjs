'use strict'
// The Windows RDP host must be a child of the process owning the HWND.
// Keep the native clipboard/focus protocol, with toolbars in the WebView.
exports.createControlsWindow = () => ({
  inline: true,
  spawn: () => require('../../out/main/relay.cjs').spawnRdp(),
  hide() {}, update() {}, dispose() {},
  // An owned HWND would cover inline controls. Reserve their measured area
  // locally without asking the server to resize when the toolbar opens.
  fit(rect, overlays) {
    let top = 0, right = rect.width
    for (const box of overlays || []) {
      if (box.height === rect.height && box.width === rect.width) continue
      if (box.x > rect.width / 2 && box.height > 100) right = Math.min(right, box.x)
      else top = Math.max(top, box.y + box.height)
    }
    return {...rect, y: rect.y + top, height: Math.max(1,rect.height-top), width: Math.max(1,right)}
  }
})
