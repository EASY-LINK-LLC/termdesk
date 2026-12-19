/**
 * Explicit physical-key subset for the isolated frame-rendering prototype.
 * Values follow FreeRDP's public RDP scancode / input definitions:
 * https://github.com/FreeRDP/FreeRDP/blob/master/include/freerdp/scancode.h
 * https://github.com/FreeRDP/FreeRDP/blob/master/include/freerdp/input.h
 *
 * Mac ABC keys use scancodes. IME and layout-specific text use Unicode. Pause,
 * PrintScreen, media and unlisted international physical keys are omitted
 * rather than guessing their special sequences or keyboard layouts.
 */
export interface PhysicalKey { scanCode: number; extended: boolean }
export interface PointerRect { x: number; y: number; width: number; height: number }
export interface RemotePoint { x: number; y: number }

const keys: Readonly<Record<string, Readonly<PhysicalKey>>> = Object.freeze({
  Escape: { scanCode: 0x01, extended: false },
  Digit1: { scanCode: 0x02, extended: false }, Digit2: { scanCode: 0x03, extended: false },
  Digit3: { scanCode: 0x04, extended: false }, Digit4: { scanCode: 0x05, extended: false },
  Digit5: { scanCode: 0x06, extended: false }, Digit6: { scanCode: 0x07, extended: false },
  Digit7: { scanCode: 0x08, extended: false }, Digit8: { scanCode: 0x09, extended: false },
  Digit9: { scanCode: 0x0a, extended: false }, Digit0: { scanCode: 0x0b, extended: false },
  Minus: { scanCode: 0x0c, extended: false }, Equal: { scanCode: 0x0d, extended: false },
  Backspace: { scanCode: 0x0e, extended: false }, Tab: { scanCode: 0x0f, extended: false },
  KeyQ: { scanCode: 0x10, extended: false }, KeyW: { scanCode: 0x11, extended: false },
  KeyE: { scanCode: 0x12, extended: false }, KeyR: { scanCode: 0x13, extended: false },
  KeyT: { scanCode: 0x14, extended: false }, KeyY: { scanCode: 0x15, extended: false },
  KeyU: { scanCode: 0x16, extended: false }, KeyI: { scanCode: 0x17, extended: false },
  KeyO: { scanCode: 0x18, extended: false }, KeyP: { scanCode: 0x19, extended: false },
  BracketLeft: { scanCode: 0x1a, extended: false }, BracketRight: { scanCode: 0x1b, extended: false },
  Enter: { scanCode: 0x1c, extended: false }, ControlLeft: { scanCode: 0x1d, extended: false },
  KeyA: { scanCode: 0x1e, extended: false }, KeyS: { scanCode: 0x1f, extended: false },
  KeyD: { scanCode: 0x20, extended: false }, KeyF: { scanCode: 0x21, extended: false },
  KeyG: { scanCode: 0x22, extended: false }, KeyH: { scanCode: 0x23, extended: false },
  KeyJ: { scanCode: 0x24, extended: false }, KeyK: { scanCode: 0x25, extended: false },
  KeyL: { scanCode: 0x26, extended: false }, Semicolon: { scanCode: 0x27, extended: false },
  Quote: { scanCode: 0x28, extended: false }, Backquote: { scanCode: 0x29, extended: false },
  ShiftLeft: { scanCode: 0x2a, extended: false }, Backslash: { scanCode: 0x2b, extended: false },
  KeyZ: { scanCode: 0x2c, extended: false }, KeyX: { scanCode: 0x2d, extended: false },
  KeyC: { scanCode: 0x2e, extended: false }, KeyV: { scanCode: 0x2f, extended: false },
  KeyB: { scanCode: 0x30, extended: false }, KeyN: { scanCode: 0x31, extended: false },
  KeyM: { scanCode: 0x32, extended: false }, Comma: { scanCode: 0x33, extended: false },
  Period: { scanCode: 0x34, extended: false }, Slash: { scanCode: 0x35, extended: false },
  ShiftRight: { scanCode: 0x36, extended: false }, NumpadMultiply: { scanCode: 0x37, extended: false },
  AltLeft: { scanCode: 0x38, extended: false }, Space: { scanCode: 0x39, extended: false },
  CapsLock: { scanCode: 0x3a, extended: false },
  F1: { scanCode: 0x3b, extended: false }, F2: { scanCode: 0x3c, extended: false },
  F3: { scanCode: 0x3d, extended: false }, F4: { scanCode: 0x3e, extended: false },
  F5: { scanCode: 0x3f, extended: false }, F6: { scanCode: 0x40, extended: false },
  F7: { scanCode: 0x41, extended: false }, F8: { scanCode: 0x42, extended: false },
  F9: { scanCode: 0x43, extended: false }, F10: { scanCode: 0x44, extended: false },
  NumLock: { scanCode: 0x45, extended: false }, ScrollLock: { scanCode: 0x46, extended: false },
  Numpad7: { scanCode: 0x47, extended: false }, Numpad8: { scanCode: 0x48, extended: false },
  Numpad9: { scanCode: 0x49, extended: false }, NumpadSubtract: { scanCode: 0x4a, extended: false },
  Numpad4: { scanCode: 0x4b, extended: false }, Numpad5: { scanCode: 0x4c, extended: false },
  Numpad6: { scanCode: 0x4d, extended: false }, NumpadAdd: { scanCode: 0x4e, extended: false },
  Numpad1: { scanCode: 0x4f, extended: false }, Numpad2: { scanCode: 0x50, extended: false },
  Numpad3: { scanCode: 0x51, extended: false }, Numpad0: { scanCode: 0x52, extended: false },
  NumpadDecimal: { scanCode: 0x53, extended: false },
  F11: { scanCode: 0x57, extended: false }, F12: { scanCode: 0x58, extended: false },
  NumpadEnter: { scanCode: 0x1c, extended: true }, ControlRight: { scanCode: 0x1d, extended: true },
  NumpadDivide: { scanCode: 0x35, extended: true }, AltRight: { scanCode: 0x38, extended: true },
  Home: { scanCode: 0x47, extended: true }, ArrowUp: { scanCode: 0x48, extended: true },
  PageUp: { scanCode: 0x49, extended: true }, ArrowLeft: { scanCode: 0x4b, extended: true },
  ArrowRight: { scanCode: 0x4d, extended: true }, End: { scanCode: 0x4f, extended: true },
  ArrowDown: { scanCode: 0x50, extended: true }, PageDown: { scanCode: 0x51, extended: true },
  Insert: { scanCode: 0x52, extended: true }, Delete: { scanCode: 0x53, extended: true },
  MetaLeft: { scanCode: 0x5b, extended: true }, MetaRight: { scanCode: 0x5c, extended: true },
  ContextMenu: { scanCode: 0x5d, extended: true },
})

export function mapPhysicalKey(code: string): PhysicalKey | null {
  if (!Object.prototype.hasOwnProperty.call(keys, code)) return null
  // Return a copy so a caller cannot alter future mappings.
  return { ...keys[code] }
}

export type KeyboardInput = ({ kind: 'key'; down: boolean } & PhysicalKey) | { kind: 'text'; text: string }
export interface KeyboardStroke {
  code: string; key: string; ctrlKey: boolean; altKey: boolean; shiftKey: boolean; metaKey: boolean
  isComposing?: boolean; keyCode?: number
}

// A matching ABC key can be sent immediately, even when the hidden input
// never receives beforeinput or the Windows app ignores Unicode key packets.
const abcSymbols:Readonly<Record<string,string>> = {
  Space:'  ', Minus:'-_', Equal:'=+', BracketLeft:'[{', BracketRight:']}', Backslash:'\\|',
  Semicolon:';:', Quote:"'\"", Backquote:'`~', Comma:',<', Period:'.>', Slash:'/?'
}
function matchesABC({code,key,shiftKey}:KeyboardStroke) {
  if (/^Key[A-Z]$/.test(code)) return key === (shiftKey ? code[3] : code[3].toLowerCase())
  if (/^Digit[0-9]$/.test(code)) return key === (shiftKey ? ')!@#$%^&*('[Number(code[5])] : code[5])
  return Object.hasOwn(abcSymbols,code) && key === abcSymbols[code][shiftKey ? 1 : 0]
}

export function validInputText(text: string) {
  if (!text || text.length > 4096 || text.includes('\0')) return false
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index)
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const low = text.charCodeAt(++index)
      if (!(low >= 0xdc00 && low <= 0xdfff)) return false
    } else if (unit >= 0xdc00 && unit <= 0xdfff) return false
  }
  return true
}

/** One controller per session; it never reads the OS clipboard or DOM contents. */
export function createKeyboardInput(options: { platform: string; send: (input: KeyboardInput) => void; release: () => void; invalidText?: () => void; paste?: () => void; remoteCopy?: () => void }) {
  const pressed = new Map<string, PhysicalKey>(), held = new Map<string, number>(), interceptedPaste = new Set<string>()
  let composing = false, committed: string | undefined, echoed: string | undefined
  const identity = (key: PhysicalKey) => `${key.extended ? 1 : 0}:${key.scanCode}`
  function text(value: string) {
    if (!value) return
    if (validInputText(value)) options.send({ kind: 'text', text: value })
    else options.invalidText?.()
  }
  function reset() { pressed.clear(); held.clear(); interceptedPaste.clear(); composing = false; committed = undefined; echoed = undefined }
  function key(event: KeyboardStroke, down: boolean): boolean {
    if (down && event.ctrlKey && event.altKey && event.shiftKey && !event.metaKey) { reset(); options.release(); return true }
    if (!down && interceptedPaste.delete(event.code)) return true
    if (down) {
      if (event.isComposing || event.keyCode === 229 || event.key === 'Dead' || event.key === 'Process') return false
      // Changing input sources may drop compositionend. Trust a fresh ordinary
      // keydown, never a final input event (which can precede compositionend).
      if (composing) {
        if (event.isComposing !== false) return false
        composing = false
        // Don't submit a remote form or send Escape while dismissing a candidate.
        if (event.key === 'Enter' || event.key === 'Escape') return true
      }
      committed = undefined; echoed = undefined
    }
    const shortcut = !event.altKey && (event.ctrlKey || options.platform === 'darwin' && event.metaKey)
    if (down && event.code === 'KeyV' && options.paste && (shortcut || interceptedPaste.has(event.code))) {
      if (!interceptedPaste.has(event.code)) { interceptedPaste.add(event.code); options.paste() }
      return true
    }
    if (down && !event.ctrlKey && !event.altKey && !event.metaKey && [...event.key].length === 1) {
      const shifted = pressed.has('ShiftLeft') || pressed.has('ShiftRight')
      if (options.platform !== 'darwin' || shifted !== event.shiftKey || !matchesABC(event)) return false
      // keydown is cancelled by the viewport. Also ignore a matching
      // trailing text event from an input method that still commits it.
      committed = echoed = event.key
    }
    let mapped = mapPhysicalKey(event.code)
    if (options.platform === 'darwin' && event.code.startsWith('Meta')) mapped = mapPhysicalKey(event.code === 'MetaRight' ? 'ControlRight' : 'ControlLeft')
    if (!mapped) return false
    if (down) {
      const previous = pressed.get(event.code)
      if (previous) { options.send({ kind: 'key', ...previous, down: true }); return true }
      if (shortcut && (event.code === 'KeyC' || event.code === 'KeyX')) options.remoteCopy?.()
      pressed.set(event.code, mapped)
      const id = identity(mapped), count = held.get(id) || 0
      held.set(id, count + 1)
      if (!count) options.send({ kind: 'key', ...mapped, down: true })
    } else {
      const previous = pressed.get(event.code)
      if (!previous) return false
      if (event.key === committed) committed = undefined
      if (event.key === echoed) echoed = undefined
      pressed.delete(event.code)
      const id = identity(previous), count = (held.get(id) || 1) - 1
      if (count) held.set(id, count)
      else { held.delete(id); options.send({ kind: 'key', ...previous, down: false }) }
    }
    return true
  }
  function compositionStart() { composing = true; committed = undefined; echoed = undefined }
  function compositionEnd(value: string) { if (!composing) return; composing = false; committed = value; echoed = value; text(value) }
  function beforeInput(value: string | null, inputType: string, isComposing = false): boolean {
    if (composing || isComposing) return false
    if (committed !== undefined && (value === committed || inputType === 'insertFromComposition')) { echoed = value || committed; committed = undefined; return true }
    if (inputType === 'insertCompositionText') return false
    if (inputType === 'insertText' || inputType === 'insertReplacementText' || inputType === 'insertFromComposition') {
      echoed = value || ''; text(value || ''); return true
    }
    return true
  }
  function input(value: string, isComposing = false) {
    if (composing || isComposing) return
    if (value === committed || value === echoed) { committed = undefined; echoed = undefined; return }
    committed = undefined; echoed = undefined; text(value)
  }
  return { key, compositionStart, compositionEnd, beforeInput, input, reset, isComposing: () => composing }
}

export const PTR_FLAGS_MOVE = 0x0800
export const PTR_FLAGS_DOWN = 0x8000
export const PTR_FLAGS_BUTTON1 = 0x1000
export const PTR_FLAGS_BUTTON2 = 0x2000
export const PTR_FLAGS_BUTTON3 = 0x4000
export const PTR_FLAGS_WHEEL = 0x0200
export const PTR_FLAGS_HWHEEL = 0x0400
export const PTR_FLAGS_WHEEL_NEGATIVE = 0x0100

export interface WheelAccumulator {
  accumulate(deltaX: number, deltaY: number, deltaMode: number, pageHeight: number): void
  drain(): number[]
  hasPending(): boolean
  reset(): void
}

/**
 * Normalize DOM wheel deltas to discrete RDP wheel steps, outside the IPC path.
 * Prototype sensitivity: 16 CSS px/line; three lines (48 px) form one 120-unit
 * notch. Page-mode events use the current viewport height supplied by the UI.
 *
 * drain() emits at most four events so a rAF caller leaves input-rate headroom
 * for pointer moves and keys. Each axis retains at most sixteen whole steps;
 * excess floods saturate rather than making a long-lived input backlog.
 *
 * MS-RDPBCGR's rotation field is signed nine-bit, not sign-and-magnitude:
 * https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-rdpbcgr/2c1ced34-340a-46cd-be6e-fc8cab7c3b17
 * Windows horizontal wheel values are positive toward the right:
 * https://learn.microsoft.com/en-us/windows/win32/inputdev/wm-mousehwheel
 */
export function createWheelAccumulator(): WheelAccumulator {
  const step = 120, maxUnits = step * 16, epsilon = 1e-7
  let horizontal = 0, vertical = 0, nextAxis: 'x' | 'y' = 'y'
  const ready = (value: number) => Math.abs(value) + epsilon >= step
  const bounded = (value: number) => Math.max(-maxUnits, Math.min(maxUnits, value))
  return {
    accumulate(deltaX, deltaY, deltaMode, pageHeight) {
      if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) || ![0, 1, 2].includes(deltaMode)) return
      if (deltaMode === 2 && (!Number.isFinite(pageHeight) || pageHeight <= 0)) return
      const pixelsPerUnit = deltaMode === 1 ? 16 : deltaMode === 2 ? Math.min(pageHeight, 65535) : 1
      horizontal = bounded(horizontal + bounded(deltaX * pixelsPerUnit * step / 48))
      // DOM +Y scrolls down; Windows/RDP positive vertical rotation scrolls up.
      vertical = bounded(vertical - bounded(deltaY * pixelsPerUnit * step / 48))
    },
    drain() {
      const flags: number[] = []
      while (flags.length < 4 && (ready(horizontal) || ready(vertical))) {
        const axis = nextAxis === 'x'
          ? ready(horizontal) ? 'x' : 'y'
          : ready(vertical) ? 'y' : 'x'
        const value = axis === 'x' ? horizontal : vertical
        const signedStep = value < 0 ? -step : step
        const remainder = Math.abs(value - signedStep) < epsilon ? 0 : value - signedStep
        if (axis === 'x') horizontal = remainder
        else vertical = remainder
        // -120 encodes as 0x188; OR-ing NEGATIVE with 120 would encode -136.
        flags.push((axis === 'x' ? PTR_FLAGS_HWHEEL : PTR_FLAGS_WHEEL) | (signedStep & 0x01ff))
        nextAxis = axis === 'x' ? 'y' : 'x'
      }
      return flags
    },
    hasPending() { return ready(horizontal) || ready(vertical) },
    reset() { horizontal = 0; vertical = 0; nextAxis = 'y' },
  }
}

export function mapPointerButton(button: number): number | null {
  if (button === 0) return PTR_FLAGS_BUTTON1
  if (button === 2) return PTR_FLAGS_BUTTON2
  if (button === 1) return PTR_FLAGS_BUTTON3
  return null
}

/** Map a CSS client point through a centered object-fit:contain desktop. */
export function projectPointer(
  clientX: number,
  clientY: number,
  rect: PointerRect,
  desktopWidth: number,
  desktopHeight: number,
  clampOutside = false,
): RemotePoint | null {
  if (![clientX, clientY, rect.x, rect.y, rect.width, rect.height, desktopWidth, desktopHeight].every(Number.isFinite)) return null
  if (rect.width <= 0 || rect.height <= 0 || !Number.isInteger(desktopWidth) || !Number.isInteger(desktopHeight) || desktopWidth < 1 || desktopHeight < 1 || desktopWidth > 0xffff || desktopHeight > 0xffff) return null
  const widthScale = rect.width / desktopWidth, heightScale = rect.height / desktopHeight
  const scale = Math.min(widthScale, heightScale)
  if (!Number.isFinite(scale) || scale <= 0) return null
  // Preserve the exact CSS edge on the fitted axis; division can otherwise turn
  // a right-edge point into 1919.9999999999998 and admit the letterbox boundary.
  const shownWidth = widthScale <= heightScale ? rect.width : desktopWidth * heightScale
  const shownHeight = heightScale <= widthScale ? rect.height : desktopHeight * widthScale
  const left = rect.x + (rect.width - shownWidth) / 2, top = rect.y + (rect.height - shownHeight) / 2
  const right = left + shownWidth, bottom = top + shownHeight
  if (![left, top, right, bottom].every(Number.isFinite)) return null
  if (!clampOutside && (clientX < left || clientY < top || clientX >= right || clientY >= bottom)) return null
  const x = (clientX - left) / shownWidth * desktopWidth
  const y = (clientY - top) / shownHeight * desktopHeight
  return {
    x: Math.max(0, Math.min(desktopWidth - 1, Math.floor(x))),
    y: Math.max(0, Math.min(desktopHeight - 1, Math.floor(y))),
  }
}
