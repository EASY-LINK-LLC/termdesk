import test from 'node:test'
import assert from 'node:assert/strict'
import net from 'node:net'
import dgram from 'node:dgram'
import { setTimeout as sleep } from 'node:timers/promises'
import { performance } from 'node:perf_hooks'
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { LossModel, WeakNetworkProxy, normalizeOptions, parseArgs } from './weaknet.mjs'

async function tcpEcho(t) {
  const sockets = new Set()
  const server = net.createServer({ allowHalfOpen: true }, socket => {
    sockets.add(socket); socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {}); socket.pipe(socket)
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)) })
  return server.address().port
}

async function udpEcho(t) {
  const server = dgram.createSocket('udp4')
  server.on('message', (message, remote) => server.send(message, remote.port, remote.address))
  await new Promise((resolve, reject) => { server.once('error', reject); server.bind(0, '127.0.0.1', resolve) })
  t.after(() => new Promise(resolve => server.close(resolve)))
  return server.address().port
}

async function proxyFor(t, options) {
  const proxy = new WeakNetworkProxy(options)
  t.after(() => proxy.close())
  await proxy.start(); return proxy
}

function echoRequest(t, port, payload) {
  const socket = net.createConnection(port, '127.0.0.1')
  t.after(() => socket.destroy())
  socket.setTimeout(4000, () => socket.destroy(new Error('test-socket-timeout')))
  return new Promise((resolve, reject) => {
    const data = []; let length = 0
    socket.on('connect', () => socket.end(payload))
    socket.on('data', chunk => { length += chunk.length; if (length > payload.length) socket.destroy(new Error('unexpected-extra-data')); else data.push(chunk) })
    socket.on('end', () => resolve(Buffer.concat(data))); socket.on('error', reject)
  })
}

async function until(check, timeout = 1000) {
  const deadline = performance.now() + timeout
  while (!check()) { if (performance.now() >= deadline) throw new Error('condition-timeout'); await sleep(5) }
}

test('target authorization and bounded options reject unsafe or invalid configuration', () => {
  assert.throws(() => normalizeOptions({ targetHost: 'example.com', targetPort: 3389 }), /allow-remote/)
  assert.throws(() => normalizeOptions({ targetHost: '192.0.2.1', targetPort: 3389 }), /allow-remote/)
  assert.throws(() => normalizeOptions({ targetPort: 0 }), /target-port/)
  assert.throws(() => normalizeOptions({ targetPort: 3389, rttMs: Infinity }), /rtt-ms/)
  assert.throws(() => normalizeOptions({ targetPort: 3389, maxConnections: 65 }), /max-connections/)
  assert.throws(() => parseArgs(['--target-port', '3389', '--password', 'not-accepted']), /invalid-argument/)
  assert.equal(normalizeOptions({ targetHost: 'localhost', targetPort: 3389 }).targetHost, '127.0.0.1')
  assert.equal(parseArgs(['--target-host', '192.0.2.1', '--target-port', '3389', '--allow-remote']).allowRemote, true)
})

test('seeded UDP burst decisions are reproducible and approximate the selected loss fraction', () => {
  const a = new LossModel(7, 20, 3), b = new LossModel(7, 20, 3), c = new LossModel(8, 20, 3)
  const seqA = Array.from({ length: 10000 }, () => a.drop()), seqB = Array.from({ length: 10000 }, () => b.drop())
  assert.deepEqual(seqA, seqB)
  assert.notDeepEqual(seqA, Array.from({ length: 10000 }, () => c.drop()))
  const fraction = seqA.filter(Boolean).length / seqA.length
  assert.ok(fraction > 0.17 && fraction < 0.23, String(fraction))
  assert.deepEqual(Array.from({ length: 20 }, () => new LossModel(0, 0, 1).drop()), Array(20).fill(false))
  assert.equal(new LossModel(0, 100, 64).drop(), true)
})

test('actual TCP echo preserves every byte and order under delay, jitter and rate pacing', { timeout: 7000 }, async t => {
  const targetPort = await tcpEcho(t)
  const proxy = await proxyFor(t, { targetPort, transport: 'tcp', rttMs: 40, jitterMs: 8, mbps: 8, seed: 7, maxQueueBytes: 65536 })
  const payload = Buffer.alloc(512 * 1024)
  for (let index = 0; index < payload.length; index++) payload[index] = index * 31 % 251
  const started = performance.now()
  const result = await echoRequest(t, proxy.port, payload)
  const elapsedMs = performance.now() - started
  assert.deepEqual(result, payload)
  assert.ok(elapsedMs >= 450, `rate gate bypassed: ${elapsedMs}`)
  assert.equal(proxy.snapshot().tcpBytesUp, payload.length)
  assert.equal(proxy.snapshot().tcpBytesDown, payload.length)
  assert.ok(proxy.snapshot().peakQueuedBytes <= proxy.options.maxTotalQueuedBytes)
  t.diagnostic(JSON.stringify({ scope: 'proxy-loopback-only', tcpBytes: payload.length, elapsedMs: Math.round(elapsedMs), configuredRttMs: 40, configuredMbpsPerDirection: 8, rdpPerformanceMeasured: false }))
})

test('small TCP request includes both injected one-way delays', { timeout: 4000 }, async t => {
  const targetPort = await tcpEcho(t)
  const proxy = await proxyFor(t, { targetPort, transport: 'tcp', rttMs: 100, jitterMs: 0, mbps: 1000 })
  const started = performance.now()
  assert.equal((await echoRequest(t, proxy.port, Buffer.from('synthetic-probe'))).toString(), 'synthetic-probe')
  const elapsedMs = performance.now() - started
  assert.ok(elapsedMs >= 95, `latency gate bypassed: ${elapsedMs}`)
  assert.ok(elapsedMs < 2500, `unexpected proxy stall: ${elapsedMs}`)
  t.diagnostic(JSON.stringify({ scope: 'proxy-loopback-only', smallEchoElapsedMs: Math.round(elapsedMs), configuredRttMs: 100, rdpPerformanceMeasured: false }))
})

test('pause/resume preserves TCP data; forced disconnect clears all per-session queues', { timeout: 5000 }, async t => {
  const targetPort = await tcpEcho(t)
  const proxy = await proxyFor(t, { targetPort, transport: 'tcp', rttMs: 20, jitterMs: 0, mbps: 100 })
  proxy.pause()
  let done = false
  const request = echoRequest(t, proxy.port, Buffer.from('synthetic-paused-data')).then(value => { done = true; return value })
  await sleep(70); assert.equal(done, false)
  proxy.resume()
  assert.equal((await request).toString(), 'synthetic-paused-data')
  const socket = net.createConnection(proxy.port, '127.0.0.1')
  socket.on('error', () => {}); t.after(() => socket.destroy())
  await new Promise(resolve => socket.once('connect', resolve))
  await until(() => proxy.snapshot().tcpConnections > 0)
  proxy.disconnect()
  await until(() => proxy.snapshot().tcpConnections === 0)
  assert.equal(proxy.snapshot().queuedBytes, 0)
  assert.equal(proxy.snapshot().scheduledTimers, 0)
  assert.equal(proxy.snapshot().queues, 0)
})

test('actual UDP echo applies seeded losses without corrupting surviving datagrams', { timeout: 6000 }, async t => {
  const targetPort = await udpEcho(t)
  async function run() {
    const proxy = await proxyFor(t, { targetPort, transport: 'udp', rttMs: 30, jitterMs: 4, mbps: 100, udpLossPercent: 20, udpBurstLength: 3, seed: 712 })
    const client = dgram.createSocket('udp4'); t.after(() => { try { client.close() } catch {} })
    const received = []
    client.on('message', message => {
      assert.equal(message.length, 128)
      const sequence = message.readUInt32BE(0)
      assert.equal(message.subarray(4).every(value => value === sequence), true)
      received.push(sequence)
    })
    for (let sequence = 0; sequence < 50; sequence++) {
      const payload = Buffer.alloc(128, sequence); payload.writeUInt32BE(sequence, 0)
      await new Promise((resolve, reject) => client.send(payload, proxy.port, '127.0.0.1', error => error ? reject(error) : resolve()))
      await sleep(2)
    }
    await sleep(200)
    const stats = proxy.snapshot()
    assert.equal(stats.udpPacketsUp, 50)
    assert.equal(stats.udpRejected, 0)
    assert.ok(stats.udpLossDrops > 0)
    assert.ok(received.length > 0 && received.length < 50)
    assert.equal(new Set(received).size, received.length)
    await proxy.close()
    assert.equal(proxy.snapshot().queuedBytes, 0)
    assert.equal(proxy.snapshot().udpFlows, 0)
    assert.equal(proxy.snapshot().scheduledTimers, 0)
    return { received, stats }
  }
  const first = await run(), second = await run()
  assert.deepEqual(first.received, second.received)
  t.diagnostic(JSON.stringify({ scope: 'proxy-loopback-only', udpSent: 50, udpEchoes: first.received.length, injectedLossDropsBothDirections: first.stats.udpLossDrops, seed: 712, rdpPerformanceMeasured: false }))
})

test('UDP queues and flow counts stay bounded during a slow flood and are reclaimed', { timeout: 5000 }, async t => {
  const targetPort = await udpEcho(t)
  const proxy = await proxyFor(t, { targetPort, transport: 'udp', rttMs: 200, jitterMs: 0, mbps: 0.01, maxUdpFlows: 2, maxUdpQueuePackets: 4, maxQueueBytes: 65536, maxTotalQueuedBytes: 65536, udpIdleMs: 100 })
  const clients = Array.from({ length: 3 }, () => dgram.createSocket('udp4'))
  t.after(() => clients.forEach(client => { try { client.close() } catch {} }))
  for (const client of clients) {
    for (let index = 0; index < 20; index++) await new Promise(resolve => client.send(Buffer.alloc(4096), proxy.port, '127.0.0.1', resolve))
  }
  await sleep(30)
  const stats = proxy.snapshot()
  assert.ok(stats.udpFlows <= 2)
  assert.ok(stats.queuedBytes <= 65536)
  assert.ok(stats.overflowDrops > 0)
  assert.ok(stats.udpRejected > 0)
  await until(() => proxy.snapshot().udpFlows === 0, 1000)
  assert.equal(proxy.snapshot().queuedBytes, 0)
  await proxy.close()
  assert.equal(proxy.snapshot().scheduledTimers, 0)
  assert.equal(proxy.snapshot().queues, 0)
})

test('UDP pause rejects datagrams and resume permits fresh traffic without old queued state', { timeout: 4000 }, async t => {
  const targetPort = await udpEcho(t)
  const proxy = await proxyFor(t, { targetPort, transport: 'udp', rttMs: 20, jitterMs: 0, mbps: 100 })
  const client = dgram.createSocket('udp4'); t.after(() => { try { client.close() } catch {} })
  const received = []; client.on('message', message => received.push(message.toString()))
  proxy.pause()
  await new Promise(resolve => client.send(Buffer.from('synthetic-paused'), proxy.port, '127.0.0.1', resolve))
  await sleep(40)
  assert.equal(received.length, 0)
  assert.equal(proxy.snapshot().udpRejected, 1)
  proxy.resume()
  await new Promise(resolve => client.send(Buffer.from('synthetic-resumed'), proxy.port, '127.0.0.1', resolve))
  await until(() => received.length === 1)
  assert.deepEqual(received, ['synthetic-resumed'])
})

test('TCP connection limit refuses extra sessions without creating upstream resources', { timeout: 4000 }, async t => {
  const targetPort = await tcpEcho(t)
  const proxy = await proxyFor(t, { targetPort, transport: 'tcp', rttMs: 20, jitterMs: 0, mbps: 100, maxConnections: 2 })
  const clients = []
  for (let index = 0; index < 3; index++) {
    const client = net.createConnection(proxy.port, '127.0.0.1')
    client.on('error', () => {}); clients.push(client)
    t.after(() => client.destroy())
    await new Promise(resolve => client.once('connect', resolve))
  }
  await until(() => proxy.snapshot().tcpRejected === 1)
  assert.equal(proxy.snapshot().tcpConnections, 2)
  assert.equal(proxy.snapshot().tcpAccepted, 2)
  proxy.disconnect()
  assert.equal(proxy.snapshot().queues, 0)
  assert.equal(proxy.snapshot().queuedBytes, 0)
})

test('CLI quit exits with an open stdin pipe and reports empty resources', { timeout: 4000 }, async t => {
  const targetPort = await tcpEcho(t)
  const child = spawn(process.execPath, [new URL('./weaknet.mjs', import.meta.url).pathname, '--target-port', String(targetPort), '--transport', 'tcp', '--rtt-ms', '0', '--jitter-ms', '0'])
  t.after(() => { if (child.exitCode === null) child.kill() })
  const lines = createInterface({ input: child.stdout })
  const events = []
  lines.on('line', line => {
    const event = JSON.parse(line); events.push(event)
    if (event.type === 'listening') child.stdin.write('quit\n')
  })
  const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) })
  assert.equal(code, 0)
  const closed = events.find(event => event.type === 'closed')
  assert.ok(closed)
  for (const key of ['tcpConnections', 'udpFlows', 'queues', 'queuedBytes', 'scheduledTimers']) assert.equal(closed[key], 0)
})
