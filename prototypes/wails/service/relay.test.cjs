'use strict'
const {test} = require('node:test')
const assert = require('node:assert/strict')
const {EventEmitter, once} = require('node:events')
const {setImmediate: tick} = require('node:timers/promises')
const {execFile, spawnRdp} = require('./relay.cjs')

function fixture() {
  const bus = new EventEmitter()
  const calls = []
  bus.command = async (action, fields) => { calls.push({action, ...fields}) }
  function emit(id, stream, text = '') {
    bus.emit(id, {stream, data:Buffer.from(text).toString('base64'), ok:true})
  }
  return {bus, calls, emit}
}

test('FIDO2 preserves device discovery and progress before the final response', async () => {
  const {bus, calls, emit} = fixture()
  let result, progress = ''
  const child = execFile('termdesk-yubikey.exe', ['--client'], {timeout:1000,maxBuffer:2048},
    (error, text) => { assert.ifError(error); result = text }, bus)
  child.stderr.on('data', bytes => { progress += bytes.toString() })
  const {id} = calls[0]
  child.stdin.write('{"action":"detect"}\n')
  await tick()
  emit(id, 'progress', 'waiting\n')
  emit(id, 'out', '{"serials":[1]}\n')
  child.stdin.write('{"check":true}\n')
  await tick()
  emit(id, 'out', '{"result":true}')
  emit(id, 'exit')
  assert.equal(progress, 'waiting\n')
  assert.equal(result, '{"serials":[1]}\n{"result":true}')
  assert.deepEqual(calls.map(x => x.action), ['fido-start','fido-write','fido-write'])
  assert.equal(bus.listenerCount(id), 0)
})

test('cancel while starting discards queued input and ignores late touches', async () => {
  const {bus, calls, emit} = fixture()
  const controller = new AbortController()
  let callbacks = 0
  const child = execFile('termdesk-yubikey.exe', ['--client'], {timeout:1000,maxBuffer:2048,signal:controller.signal},
    error => { assert.ok(error); callbacks++ }, bus)
  child.stdin.write('{"action":"detect"}\n')
  controller.abort()
  await tick()
  emit(calls[0].id, 'progress', 'touch\n')
  emit(calls[0].id, 'exit')
  assert.equal(callbacks, 1)
  assert.deepEqual(calls.map(x => x.action), ['fido-start','fido-cancel'])
})

test('RDP sessions keep their own byte streams and ordered EOF', async () => {
  const {bus, calls, emit} = fixture()
  const a = spawnRdp(bus), b = spawnRdp(bus)
  const received = []
  a.stdout.on('data', bytes => received.push(bytes.toString()))
  a.stdin.write('a')
  a.stdin.end('b')
  await once(a.stdin, 'finish')
  emit(calls[1].id, 'out', 'second')
  emit(calls[0].id, 'out', 'first')
  emit(calls[0].id, 'exit')
  b.kill()
  await tick()
  assert.deepEqual(received, ['first'])
  assert.deepEqual(calls.map(x => x.action), ['rdphost-start','rdphost-start','rdphost-write','rdphost-write','rdphost-end','rdphost-cancel'])
  assert.equal(a.exitCode, 0)
  assert.equal(b.signalCode, 'SIGKILL')
  assert.deepEqual(bus.eventNames(), [])
})
