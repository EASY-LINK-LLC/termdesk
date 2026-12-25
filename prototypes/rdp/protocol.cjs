'use strict'
const { isIP } = require('node:net')
const { domainToASCII } = require('node:url')
const { StringDecoder } = require('node:string_decoder')
const MAX_FRAME_BYTES = 64 * 1024 * 1024
const MAX_HEADER_BYTES = 64 * 1024
const MAX_PIXELS = MAX_FRAME_BYTES / 4
function integer(value, min, max, name) {
  if (!Number.isSafeInteger(value) || value < min || value > max) throw new Error(`invalid-${name}`)
  return value
}
function text(value, max, name, required = true) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value) || required && !value.trim()) throw new Error(`invalid-${name}`)
  return value
}
function dimensions(width, height) {
  integer(width, 320, 8192, 'width'); integer(height, 200, 8192, 'height')
  if (width * height > MAX_PIXELS) throw new Error('invalid-desktop-size')
  return { width, height }
}
function connectRequest(value) {
  if (!value || typeof value !== 'object') throw new Error('invalid-connect')
  let host = text(value.host, 253, 'host').trim().replace(/^\[|\]$/g, '')
  if (/[\s/\\?#@]/.test(host)) throw new Error('invalid-host')
  if (!isIP(host)) {
    host = domainToASCII(host)
    if (!host || !/^(?=.{1,253}$)[a-z\d](?:[a-z\d.-]*[a-z\d])?\.?$/i.test(host) || host.includes('..') || host.split('.').some(label => label.length > 63 || /^-|-$/.test(label))) throw new Error('invalid-host')
  }
  const port = integer(value.port, 1, 65535, 'port')
  const username = text(value.username, 256, 'username').trim()
  const domain = text(value.domain ?? '', 256, 'domain', false).trim()
  if (typeof value.password !== 'string' || value.password.length > 4096 || value.password.includes('\0')) throw new Error('invalid-password')
  const network = value.network ?? 'auto'
  if (!['auto', 'tcp'].includes(network)) throw new Error('invalid-network')
  return { host, port, username, domain, password: value.password, ...dimensions(value.width, value.height), network }
}
function boundsRequest(value, content) {
  if (!value || typeof value !== 'object' || !value.rect) throw new Error('invalid-bounds')
  const { rect } = value
  for (const key of ['x', 'y', 'width', 'height']) if (!Number.isFinite(rect[key])) throw new Error('invalid-bounds')
  const x = Math.max(0, Math.min(content.width, Math.round(rect.x)))
  const y = Math.max(0, Math.min(content.height, Math.round(rect.y)))
  const width = Math.max(0, Math.min(content.width - x, Math.round(rect.width)))
  const height = Math.max(0, Math.min(content.height - y, Math.round(rect.height)))
  const overlays = []
  if (value.overlays !== undefined) {
    const floating = value.floating === true
    if (!Array.isArray(value.overlays) || value.overlays.length > (floating ? 8 : 2)) throw new Error('invalid-overlays')
    for (const box of value.overlays) {
      if (!box || !['x', 'y', 'width', 'height'].every(key => Number.isSafeInteger(box[key])) || box.width < 0 || box.height < 0) throw new Error('invalid-overlays')
      const left = Math.max(0, box.x), top = Math.max(0, box.y)
      const right = Math.min(floating ? content.width : width, box.x + box.width), bottom = Math.min(floating ? content.height : height, box.y + box.height)
      if (right > left && bottom > top) overlays.push({ x: left, y: top, width: right - left, height: bottom - top })
    }
  }
  return { ...(value.overlays !== undefined ? { overlays } : {}), rect: { x, y, width, height }, visible: value.visible === true && width > 0 && height > 0, focused: value.focused === true }
}
function inputRequest(value, desktop) {
  if (value?.kind === 'text') {
    if (typeof value.text !== 'string' || !value.text.length || value.text.length > 4096 || value.text.includes('\0') || !value.text.isWellFormed()) throw new Error('invalid-input-text')
    return { type: 'input', kind: 'text', text: value.text }
  }
  if (value?.kind === 'key') return { type: 'input', kind: 'key', scanCode: integer(value.scanCode, 1, 255, 'scan-code'), down: value.down === true, extended: value.extended === true }
  if (value?.kind === 'pointer') return { type: 'input', kind: 'pointer', x: integer(value.x, 0, desktop.width - 1, 'pointer-x'), y: integer(value.y, 0, desktop.height - 1, 'pointer-y'), flags: integer(value.flags, 0, 65535, 'pointer-flags') }
  throw new Error('invalid-input')
}
function validateFrame(header) {
  integer(header.seq, 1, Number.MAX_SAFE_INTEGER, 'frame-seq')
  integer(header.width, 1, 8192, 'frame-desktop-width'); integer(header.height, 1, 8192, 'frame-desktop-height')
  if (header.width * header.height > MAX_PIXELS) throw new Error('invalid-desktop-size')
  const r = header.rect
  if (!r || header.format !== 'rgba') throw new Error('invalid-frame-format')
  integer(r.x, 0, header.width - 1, 'frame-x'); integer(r.y, 0, header.height - 1, 'frame-y')
  integer(r.width, 1, header.width - r.x, 'frame-width'); integer(r.height, 1, header.height - r.y, 'frame-height')
  if (header.stride !== r.width * 4 || header.bytes !== header.stride * r.height) throw new Error('invalid-frame-length')
}
// Copies each payload byte once, rather than repeatedly concatenating a growing 4K frame.
class EnvelopeDecoder {
  constructor(onMessage) { this.onMessage = onMessage; this.prefix = Buffer.alloc(4); this.offset = 0; this.stage = 'prefix'; this.buffer = this.prefix; this.header = null }
  write(chunk) {
    if (!Buffer.isBuffer(chunk)) chunk = Buffer.from(chunk)
    let position = 0
    while (position < chunk.length) {
      const count = Math.min(this.buffer.length - this.offset, chunk.length - position)
      chunk.copy(this.buffer, this.offset, position, position + count); position += count; this.offset += count
      if (this.offset !== this.buffer.length) continue
      if (this.stage === 'prefix') {
        const length = integer(this.prefix.readUInt32BE(0), 2, MAX_HEADER_BYTES, 'header-size')
        this.stage = 'header'; this.buffer = Buffer.alloc(length); this.offset = 0
      } else if (this.stage === 'header') {
        const header = JSON.parse(this.buffer.toString('utf8'))
        if (!header || typeof header !== 'object' || typeof header.type !== 'string') throw new Error('invalid-native-event')
        integer(header.bytes, 0, MAX_FRAME_BYTES, 'payload-size')
        if (header.type === 'frame') validateFrame(header)
        else if (header.bytes !== 0) throw new Error('unexpected-native-payload')
        if (header.bytes) { this.header = header; this.stage = 'payload'; this.buffer = Buffer.alloc(header.bytes); this.offset = 0 }
        else { this.reset(); this.onMessage(header) }
      } else {
        const header = this.header, data = this.buffer
        this.reset(); this.onMessage({ ...header, data })
      }
    }
  }
  reset() { this.stage = 'prefix'; this.buffer = this.prefix; this.offset = 0; this.header = null }
  finish() { if (this.stage !== 'prefix' || this.offset !== 0) throw new Error('truncated-native-message') }
}
class JsonLineDecoder {
  constructor(onMessage) { this.onMessage = onMessage; this.pending = ''; this.decoder = new StringDecoder('utf8') }
  write(chunk) {
    this.pending += this.decoder.write(chunk)
    let end
    while ((end = this.pending.indexOf('\n')) >= 0) {
      const line = this.pending.slice(0, end).trim(); this.pending = this.pending.slice(end + 1)
      if (Buffer.byteLength(line) > MAX_HEADER_BYTES) throw new Error('native-line-too-large')
      if (line) this.onMessage(JSON.parse(line))
    }
    if (Buffer.byteLength(this.pending) > MAX_HEADER_BYTES) throw new Error('native-line-too-large')
  }
  finish() { this.pending += this.decoder.end(); if (this.pending.trim()) throw new Error('truncated-native-message') }
}
function cleanMetrics(source) {
  const result = {}
  if ([10, 9, 8].includes(source?.rdpControlVersion)) result.rdpControlVersion = source.rdpControlVersion
  if (Number.isInteger(source?.requestedDesktopScale) && source.requestedDesktopScale >= 100 && source.requestedDesktopScale <= 500) result.requestedDesktopScale = source.requestedDesktopScale
  for (const key of ['initialScaleAccepted', 'pixelAligned', 'displayUpdateAccepted']) {
    if (typeof source?.[key] === 'boolean') result[key] = source[key]
  }
  for (const key of ['remoteWidth', 'remoteHeight']) {
    const value = source?.[key]
    if (value === null || Number.isInteger(value) && value > 0 && value <= 8192) result[key] = value
  }
  if (source?.displayUpdateError === null || typeof source?.displayUpdateError === 'string' && /^0x[0-9A-F]{8}$/.test(source.displayUpdateError)) result.displayUpdateError = source.displayUpdateError
  if (typeof source?.ownedDesktop === 'boolean') result.ownedDesktop = source.ownedDesktop
  if (typeof source?.desktopCursorChanged === 'boolean') result.desktopCursorChanged = source.desktopCursorChanged
  const allowed = ['fps', 'frames', 'frameMs', 'renderMs', 'rttMs', 'bandwidthKbps', 'bytesReceived', 'bytesSent', 'queueDepth', 'coalescedUpdates', 'cpuPercent', 'memoryMB', 'transport', 'decoder', 'backendVersion', 'rendererKind', 'udpNegotiated', 'engine', 'udp', 'qualityLevel', 'rttRaw', 'bandwidthRaw', 'urcpRequested', 'hardwareDecodeRequested', 'desktopWidth', 'desktopHeight', 'viewportWidth', 'viewportHeight', 'requestedDesktopWidth', 'requestedDesktopHeight']
  for (const key of allowed) {
    const value = source?.[key]
    if (value === null || typeof value === 'number' && Number.isFinite(value) && Math.abs(value) < Number.MAX_SAFE_INTEGER || typeof value === 'boolean' || typeof value === 'string' && /^[a-zA-Z0-9 ._+:/()-]{0,100}$/.test(value)) result[key] = value
  }
  return result
}
function nativeReasonCode(value) {
  if (typeof value !== 'string') return undefined
  const match = /^(rdp-disconnected|activex-fatal)-(0|[1-9][0-9]{0,9})$/.exec(value)
  return match && match[0] === value && Number(match[2]) <= 2147483647 ? value : undefined
}
module.exports = { MAX_FRAME_BYTES, MAX_HEADER_BYTES, dimensions, connectRequest, boundsRequest, inputRequest, validateFrame, EnvelopeDecoder, JsonLineDecoder, cleanMetrics, nativeReasonCode }
