'use strict'
// Explicit node:test entry; excluded from the production Vitest naming convention.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { connectRequest, boundsRequest, inputRequest, EnvelopeDecoder, JsonLineDecoder, cleanMetrics, nativeReasonCode, MAX_FRAME_BYTES } = require('../protocol.cjs')
const request = { host: '192.0.2.1', port: 3389, username: 'Administrator', domain: '', password: ' test\n密码 ', width: 1920, height: 1080, network: 'auto' }
function envelope(header, data = Buffer.alloc(0)) { const json = Buffer.from(JSON.stringify({ ...header, bytes: data.length })); const prefix = Buffer.alloc(4); prefix.writeUInt32BE(json.length); return Buffer.concat([prefix, json, data]) }
test('connect accepts IPv4, IPv6 and IDNA while preserving password bytes and dropping extras', () => {
  const result = connectRequest({ ...request, credentialId: 'not-accepted', executable: '/bin/sh' })
  assert.equal(result.password, request.password); assert.equal(result.executable, undefined); assert.equal(result.credentialId, undefined)
  assert.equal(connectRequest({ ...request, host: '[2001:db8::1]' }).host, '2001:db8::1')
  assert.equal(connectRequest({ ...request, host: '例子.测试' }).host, 'xn--fsqu00a.xn--0zwm56d')
})
test('destination never silently strips a URL, path, query or account prefix', () => {
  for (const host of ['https://example.com', 'example.com/path', 'example.com?query', 'example.com#hash', 'user@example.com', '127.0.0.1/', 'a\\b', 'a b', 'a\nb', 'a..b', '-a.example']) assert.throws(() => connectRequest({ ...request, host }))
})
test('connect rejects invalid ports, oversized desktop and unsupported network values', () => {
  for (const port of [0, 65536, 1.1, '3389']) assert.throws(() => connectRequest({ ...request, port }))
  assert.throws(() => connectRequest({ ...request, width: 8192, height: 8192 }))
  assert.throws(() => connectRequest({ ...request, network: 'shell' }))
  assert.throws(() => connectRequest({ ...request, password: 'x\0y' }))
})
test('bounds are clamped to owned content area and zero-size view is hidden', () => {
  assert.deepEqual(boundsRequest({ rect: { x: -20, y: 40, width: 2000, height: 1000 }, visible: true, focused: true }, { width: 1000, height: 700 }), { rect: { x: 0, y: 40, width: 1000, height: 660 }, visible: true, focused: true })
  assert.equal(boundsRequest({ rect: { x: 2000, y: 0, width: 20, height: 20 }, visible: true }, { width: 1000, height: 700 }).visible, false)
  assert.throws(() => boundsRequest({ rect: { x: NaN, y: 0, width: 20, height: 20 } }, { width: 1000, height: 700 }))
})
test('keyboard and pointer contract rejects malformed or off-desktop input', () => {
  assert.deepEqual(inputRequest({ kind: 'key', scanCode: 30, down: true }, request), { type: 'input', kind: 'key', scanCode: 30, down: true, extended: false })
  assert.throws(() => inputRequest({ kind: 'key', scanCode: 256 }, request))
  assert.throws(() => inputRequest({ kind: 'pointer', x: 1920, y: 0, flags: 0x0800 }, request))
})
test('Unicode committed text preserves Chinese and surrogate pairs and rejects malformed input', () => {
  const text = '中文输入，测试 😀\n第二行'
  assert.deepEqual(inputRequest({ kind: 'text', text }, request), { type: 'input', kind: 'text', text })
  for (const text of ['', 'a\0b', '\ud800', '\udc00', 'a'.repeat(4097)]) assert.throws(() => inputRequest({ kind: 'text', text }, request))
})
test('binary frames survive every-byte fragmentation, combined messages and arbitrary pixel data', () => {
  const payload = Buffer.from([0, 255, 10, 13, 123, 0, 1, 255])
  const source = Buffer.concat([envelope({ type: 'ready' }), envelope({ type: 'frame', seq: 1, width: 320, height: 200, rect: { x: 4, y: 8, width: 2, height: 1 }, stride: 8, format: 'rgba' }, payload), envelope({ type: 'state', state: 'connected' })])
  const output = [], decoder = new EnvelopeDecoder(value => output.push(value))
  for (const byte of source) decoder.write(Buffer.from([byte]))
  decoder.finish(); assert.equal(output.length, 3); assert.deepEqual(output[1].data, payload)
  const all = []; new EnvelopeDecoder(value => all.push(value)).write(source); assert.equal(all.length, 3)
})
test('invalid frame lengths, out-of-bounds updates, oversized payloads and partial EOF fail closed', () => {
  const make = header => { const data = Buffer.from(JSON.stringify(header)); const prefix = Buffer.alloc(4); prefix.writeUInt32BE(data.length); return Buffer.concat([prefix, data]) }
  const base = { type: 'frame', bytes: 4, seq: 1, width: 320, height: 200, rect: { x: 0, y: 0, width: 1, height: 1 }, stride: 4, format: 'rgba' }
  for (const header of [{ ...base, bytes: MAX_FRAME_BYTES + 1 }, { ...base, stride: 8 }, { ...base, rect: { x: 320, y: 0, width: 1, height: 1 } }, { type: 'metrics', bytes: 4 }, { ...base, seq: 0 }]) assert.throws(() => new EnvelopeDecoder(() => {}).write(make(header)))
  const decoder = new EnvelopeDecoder(() => {}); decoder.write(make(base)); assert.throws(() => decoder.finish())
})
test('Windows JSON lines preserve split Unicode and reject oversized partial output', () => {
  const output = [], decoder = new JsonLineDecoder(value => output.push(value))
  const bytes = Buffer.from(JSON.stringify({ type: 'state', message: '连接' }) + '\r\n')
  for (const byte of bytes) decoder.write(Buffer.from([byte]))
  decoder.finish(); assert.equal(output[0].message, '连接')
  assert.throws(() => new JsonLineDecoder(() => {}).write(Buffer.alloc(65537, 0x61)))
})
test('diagnostics whitelist excludes authentication objects, payloads and nonfinite values', () => {
  assert.deepEqual(cleanMetrics({ fps: 30, rttMs: null, transport: 'tcp+udp', username: 'secret-user', password: 'secret', data: Buffer.alloc(4), bandwidthKbps: Infinity }), { fps: 30, rttMs: null, transport: 'tcp+udp' })
  const windows = { engine: 'mstscax', udp: null, qualityLevel: 3, rttRaw: 250, bandwidthRaw: 5000000, urcpRequested: true, hardwareDecodeRequested: false }
  assert.deepEqual(cleanMetrics({ ...windows, password: 'secret', credential: { password: 'secret' } }), windows)
  assert.deepEqual(cleanMetrics({textPasteStage:'keys-sent'}), {})
  assert.deepEqual(cleanMetrics({textPasteStage:'arbitrary text'}), {})
  assert.deepEqual(cleanMetrics({ownedDesktop:true}), {ownedDesktop:true})
  assert.deepEqual(cleanMetrics({ownedDesktop:false}), {ownedDesktop:false})
  assert.deepEqual(cleanMetrics({ownedDesktop:'untrusted'}), {})
})
test('numeric Windows error codes accept only bounded native reason families', () => {
  for (const code of ['rdp-disconnected-2825', 'rdp-disconnected-0', 'activex-fatal-2147483647']) assert.equal(nativeReasonCode(code), code)
  for (const code of ['rdp-disconnected-2147483648', 'rdp-disconnected--1', 'rdp-disconnected-01', 'rdp-disconnected-1\n', 'activex-fatal-1 password=secret', 'password-secret', null, {}, 2825]) assert.equal(nativeReasonCode(code), undefined)
})

test('desktop pointer diagnostic exposes only a boolean and floating panels stay bounded', () => {
  assert.deepEqual(cleanMetrics({desktopCursorChanged:true,cursorHandle:123,x:12,y:23}),{desktopCursorChanged:true})
  assert.deepEqual(cleanMetrics({desktopCursorChanged:false}),{desktopCursorChanged:false})
  assert.deepEqual(cleanMetrics({desktopCursorChanged:'invalid'}),{})
  const rect={x:0,y:0,width:800,height:600}
  const view={rect,visible:true,floating:true,modal:true,overlays:Array(5).fill({x:400,y:300,width:300,height:200})}
  assert.equal(boundsRequest(view,rect).overlays.length,5)
  assert.throws(()=>boundsRequest({...view,overlays:Array(9).fill(rect)},rect),/invalid-overlays/)
})

test('Windows display diagnostics distinguish the reported desktop and validate the failure code', () => {
  const metrics = {remoteWidth:1420,remoteHeight:862,pixelAligned:true,displayUpdateAccepted:false,displayUpdateError:'0x80004005'}
  assert.deepEqual(cleanMetrics(metrics), metrics)
  assert.deepEqual(cleanMetrics({remoteWidth:-1,remoteHeight:8193,pixelAligned:'yes',displayUpdateAccepted:1,displayUpdateError:'sensitive text'}), {})
  assert.deepEqual(cleanMetrics({displayUpdateError:null}), {displayUpdateError:null})
})
