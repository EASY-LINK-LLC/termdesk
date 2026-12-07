#!/usr/bin/env node
// Application-layer impairment harness. Never drops bytes from a TCP stream.
import net from 'node:net'
import dgram from 'node:dgram'
import { createInterface } from 'node:readline'
import { pathToFileURL } from 'node:url'
import { performance } from 'node:perf_hooks'

const MiB = 1024 * 1024
const loopback = value => value === 'localhost' || value === '::1' || /^127(?:\.\d{1,3}){3}$/.test(value)

function number(value, name, min, max, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || integer && !Number.isInteger(value)) throw new Error(`invalid-${name}`)
  return value
}

export function normalizeOptions(input = {}) {
  const targetHost = String(input.targetHost ?? '127.0.0.1')
  if (!targetHost || targetHost.length > 253 || /[\s\0]/.test(targetHost)) throw new Error('invalid-target-host')
  if (!input.allowRemote && !loopback(targetHost)) throw new Error('remote-target-requires-allow-remote')
  if (net.isIP(targetHost) === 4 && !targetHost.split('.').every(value => Number(value) <= 255)) throw new Error('invalid-target-host')
  const transport = input.transport ?? 'both'
  if (!['tcp', 'udp', 'both'].includes(transport)) throw new Error('invalid-transport')
  return {
    targetHost: targetHost === 'localhost' ? '127.0.0.1' : targetHost,
    targetPort: number(input.targetPort, 'target-port', 1, 65535, true),
    listenPort: number(input.listenPort ?? 0, 'listen-port', 0, 65535, true),
    transport,
    rttMs: number(input.rttMs ?? 250, 'rtt-ms', 0, 5000),
    jitterMs: number(input.jitterMs ?? 20, 'jitter-ms', 0, 2500),
    mbps: number(input.mbps ?? 5, 'mbps', 0.01, 10000),
    udpLossPercent: number(input.udpLossPercent ?? 0, 'udp-loss-percent', 0, 100),
    udpBurstLength: number(input.udpBurstLength ?? 1, 'udp-burst-length', 1, 64, true),
    seed: number(input.seed ?? 1, 'seed', 0, 0xffffffff, true),
    maxConnections: number(input.maxConnections ?? 16, 'max-connections', 1, 64, true),
    maxUdpFlows: number(input.maxUdpFlows ?? 16, 'max-udp-flows', 1, 64, true),
    maxQueueBytes: number(input.maxQueueBytes ?? MiB, 'max-queue-bytes', 65536, 16 * MiB, true),
    maxTotalQueuedBytes: number(input.maxTotalQueuedBytes ?? 16 * MiB, 'max-total-queued-bytes', 65536, 64 * MiB, true),
    maxUdpQueuePackets: number(input.maxUdpQueuePackets ?? 256, 'max-udp-queue-packets', 1, 2048, true),
    udpIdleMs: number(input.udpIdleMs ?? 30000, 'udp-idle-ms', 100, 120000),
    allowRemote: Boolean(input.allowRemote)
  }
}

export function seededRandom(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let value = Math.imul(state ^ state >>> 15, 1 | state)
    value ^= value + Math.imul(value ^ value >>> 7, 61 | value)
    return ((value ^ value >>> 14) >>> 0) / 4294967296
  }
}

// Fixed burst size, calibrated burst-start probability so the long-run loss
// fraction approaches lossPercent, rather than multiplying it by burstLength.
export class LossModel {
  constructor(seed, lossPercent, burstLength = 1) {
    this.random = seededRandom(seed)
    const fraction = number(lossPercent, 'loss-percent', 0, 100) / 100
    this.length = number(burstLength, 'burst-length', 1, 64, true)
    this.probability = fraction / (this.length - fraction * (this.length - 1))
    this.remaining = 0
  }
  drop() {
    if (this.remaining > 0) { this.remaining--; return true }
    if (this.random() >= this.probability) return false
    this.remaining = this.length - 1
    return true
  }
}

class DelayedQueue {
  constructor(owner, seed, send, pressure, exhausted, kind = 'tcp') {
    this.owner = owner; this.random = seededRandom(seed); this.send = send
    this.pressure = pressure; this.exhausted = exhausted; this.kind = kind
    this.queue = []; this.bytes = 0; this.timer = null; this.waiting = false
    this.ended = false; this.disposed = false; this.availableAt = performance.now()
    owner.queues.add(this)
  }
  enqueue(data) {
    if (this.disposed) return false
    const { options, counters } = this.owner
    if (this.bytes + data.length > options.maxQueueBytes || this.owner.queuedBytes + data.length > options.maxTotalQueuedBytes || this.kind === 'udp' && this.queue.length >= options.maxUdpQueuePackets) {
      counters.overflowDrops++
      return false
    }
    const delay = Math.max(0, options.rttMs / 2 + (this.random() * 2 - 1) * options.jitterMs)
    // Owned copy: socket buffers are never retained or passed to diagnostics.
    this.queue.push({ data: Buffer.from(data), due: performance.now() + delay, readyAt: null })
    this.bytes += data.length; this.owner.queuedBytes += data.length
    counters.peakQueuedBytes = Math.max(counters.peakQueuedBytes, this.owner.queuedBytes)
    if (this.bytes >= options.maxQueueBytes / 2) this.pressure?.(true)
    this.schedule(); return true
  }
  schedule() {
    if (this.disposed || this.timer || this.waiting || this.owner.paused) return
    const first = this.queue[0]
    if (!first) {
      this.pressure?.(false)
      if (this.ended) this.exhausted?.()
      return
    }
    if (first.readyAt === null) first.readyAt = Math.max(first.due, this.availableAt, performance.now()) + first.data.length * 8 / (this.owner.options.mbps * 1000)
    const wait = Math.max(0, first.readyAt - performance.now())
    this.timer = setTimeout(() => { this.timer = null; this.deliver(first) }, wait)
  }
  deliver(first) {
    if (this.disposed || this.owner.paused || this.queue[0] !== first) return
    // Timer granularity can wake early; don't bypass the configured gate.
    if (performance.now() + 0.1 < first.readyAt) { this.schedule(); return }
    this.queue.shift(); this.bytes -= first.data.length; this.owner.queuedBytes -= first.data.length
    this.availableAt = performance.now()
    if (this.bytes < this.owner.options.maxQueueBytes / 4) this.pressure?.(false)
    this.waiting = true
    let result
    try { result = this.send(first.data) } catch { this.owner.counters.sendErrors++; this.dispose(); this.exhausted?.(); return }
    if (result && typeof result.then === 'function') {
      result.then(() => this.ready(), () => { this.owner.counters.sendErrors++; this.dispose(); this.exhausted?.() })
    } else if (result !== false) this.ready()
  }
  ready() { if (!this.disposed) { this.waiting = false; this.schedule() } }
  finish() { this.ended = true; this.schedule() }
  pause() {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (this.queue[0]) this.queue[0].readyAt = null
    this.pressure?.(true)
  }
  resume() { this.availableAt = performance.now(); this.pressure?.(this.bytes >= this.owner.options.maxQueueBytes / 2); this.schedule() }
  dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.timer) clearTimeout(this.timer)
    this.timer = null; this.owner.queuedBytes -= this.bytes; this.bytes = 0
    this.queue.length = 0; this.owner.queues.delete(this)
  }
}

export class WeakNetworkProxy {
  constructor(input) {
    this.options = normalizeOptions(input)
    this.queues = new Set(); this.connections = new Set(); this.flows = new Map()
    this.queuedBytes = 0; this.paused = false; this.closed = false; this.ordinal = 0
    this.tcp = null; this.udp = null; this.idleTimer = null; this.port = null
    this.counters = { tcpAccepted: 0, tcpRejected: 0, tcpBytesUp: 0, tcpBytesDown: 0, udpFlowsCreated: 0, udpRejected: 0, udpPacketsUp: 0, udpPacketsDown: 0, udpLossDrops: 0, overflowDrops: 0, sendErrors: 0, peakQueuedBytes: 0 }
  }
  async start() {
    if (this.closed || this.port !== null) throw new Error('proxy-already-started-or-closed')
    try {
      if (this.options.transport !== 'udp') {
        this.tcp = net.createServer({ allowHalfOpen: true }, client => this.acceptTcp(client))
        await new Promise((resolve, reject) => { this.tcp.once('error', reject); this.tcp.listen(this.options.listenPort, '127.0.0.1', () => { this.tcp.removeListener('error', reject); resolve() }) })
        this.port = this.tcp.address().port
        this.tcp.on('error', () => { this.counters.sendErrors++ })
      }
      if (this.options.transport !== 'tcp') {
        this.udp = dgram.createSocket('udp4')
        this.udp.on('message', (data, remote) => this.acceptUdp(data, remote))
        await new Promise((resolve, reject) => { this.udp.once('error', reject); this.udp.bind(this.port ?? this.options.listenPort, '127.0.0.1', () => { this.udp.removeListener('error', reject); resolve() }) })
        this.port = this.udp.address().port
        this.udp.on('error', () => { this.counters.sendErrors++ })
        this.idleTimer = setInterval(() => {
          const now = performance.now()
          for (const flow of this.flows.values()) if (now - flow.activeAt >= this.options.udpIdleMs) flow.close()
        }, Math.min(this.options.udpIdleMs, 1000))
        this.idleTimer.unref()
      }
      if (loopback(this.options.targetHost) && this.port === this.options.targetPort) throw new Error('proxy-target-would-loop')
      return { host: '127.0.0.1', port: this.port }
    } catch (error) { await this.close(); throw error }
  }
  acceptTcp(client) {
    if (this.closed || this.connections.size >= this.options.maxConnections) { this.counters.tcpRejected++; client.destroy(); return }
    this.counters.tcpAccepted++
    const target = net.createConnection({ host: this.options.targetHost, port: this.options.targetPort, allowHalfOpen: true })
    client.setNoDelay(true); target.setNoDelay(true)
    const item = { client, target, close: null }
    const seed = this.options.seed ^ ++this.ordinal
    let upBlocked = false, downBlocked = false, targetReady = false
    const pump = (source, queue, allowed) => {
      // Read fixed bounded pieces instead of accepting arbitrary socket 'data'
      // chunks, which may exceed a small configured queue cap.
      while (!this.paused && !source.destroyed && allowed() && source.readableLength > 0) {
        const data = source.read(Math.min(16384, source.readableLength))
        if (!data) break
        if (!queue.enqueue(data)) { item.close(); break }
      }
      if (!source.destroyed && source.readableLength === 0) source.read(0)
    }
    const up = new DelayedQueue(this, seed, data => { this.counters.tcpBytesUp += data.length; return target.write(data) }, blocked => {
      upBlocked = blocked
      if (!blocked) queueMicrotask(() => pump(client, up, () => targetReady && !upBlocked))
    }, () => { if (!target.destroyed) target.end() })
    const down = new DelayedQueue(this, seed ^ 0x873a23, data => { this.counters.tcpBytesDown += data.length; return client.write(data) }, blocked => {
      downBlocked = blocked
      if (!blocked) queueMicrotask(() => pump(target, down, () => !downBlocked))
    }, () => { if (!client.destroyed) client.end() })
    item.close = () => { if (!this.connections.delete(item)) return; up.dispose(); down.dispose(); client.destroy(); target.destroy() }
    this.connections.add(item)
    client.on('readable', () => pump(client, up, () => targetReady && !upBlocked))
    target.on('readable', () => pump(target, down, () => !downBlocked))
    client.on('end', () => up.finish()); target.on('end', () => down.finish())
    client.on('drain', () => down.ready()); target.on('drain', () => up.ready())
    client.on('error', item.close); target.on('error', item.close)
    client.on('close', item.close)
    // A normal upstream FIN may arrive while delayed downstream bytes are
    // still queued. Keep those bytes until the client receives its own FIN.
    target.on('close', hadError => { if (hadError || !down.ended) item.close() })
    target.once('connect', () => { targetReady = true; pump(client, up, () => !upBlocked) })
    if (this.paused) { up.pause(); down.pause() }
  }
  acceptUdp(data, remote) {
    if (this.closed || this.paused || remote.address !== '127.0.0.1' || data.length > 65507) { this.counters.udpRejected++; return }
    const key = `${remote.address}:${remote.port}`
    let flow = this.flows.get(key)
    if (!flow) {
      if (this.flows.size >= this.options.maxUdpFlows) { this.counters.udpRejected++; return }
      const upstream = dgram.createSocket(net.isIP(this.options.targetHost) === 6 ? 'udp6' : 'udp4')
      const seed = this.options.seed ^ ++this.ordinal
      const lossUp = new LossModel(seed ^ 0x56372a, this.options.udpLossPercent, this.options.udpBurstLength)
      const lossDown = new LossModel(seed ^ 0xa82313, this.options.udpLossPercent, this.options.udpBurstLength)
      const send = (socket, payload, port, host) => new Promise((resolve, reject) => {
        if (this.closed) { resolve(); return }
        const done = error => error ? reject(error) : resolve()
        if (port === undefined) socket.send(payload, done)
        else socket.send(payload, port, host, done)
      })
      flow = { activeAt: performance.now(), ready: false, close: null }
      const up = new DelayedQueue(this, seed, payload => send(upstream, payload), null, null, 'udp')
      up.waiting = true
      const down = new DelayedQueue(this, seed ^ 0x873a23, payload => send(this.udp, payload, remote.port, remote.address), null, null, 'udp')
      flow.close = () => {
        if (!this.flows.delete(key)) return
        up.dispose(); down.dispose()
        try { upstream.close() } catch {}
      }
      flow.receive = payload => {
        flow.activeAt = performance.now(); this.counters.udpPacketsUp++
        if (lossUp.drop()) { this.counters.udpLossDrops++; return }
        up.enqueue(payload)
      }
      upstream.on('error', () => { this.counters.sendErrors++; flow.close() })
      upstream.on('message', payload => {
        if (this.closed || this.paused) { this.counters.udpRejected++; return }
        flow.activeAt = performance.now(); this.counters.udpPacketsDown++
        if (lossDown.drop()) { this.counters.udpLossDrops++; return }
        down.enqueue(payload)
      })
      this.flows.set(key, flow); this.counters.udpFlowsCreated++
      // Queue the first datagram until the connected UDP socket has its peer.
      flow.receive(data)
      upstream.connect(this.options.targetPort, this.options.targetHost, () => {
        if (!this.flows.has(key) || this.closed) return
        flow.ready = true; up.ready()
      })
    } else flow.receive(data)
  }
  pause() { this.paused = true; for (const queue of this.queues) queue.pause() }
  resume() { if (this.closed) return; this.paused = false; for (const queue of this.queues) queue.resume() }
  disconnect() { for (const item of [...this.connections]) item.close(); for (const flow of [...this.flows.values()]) flow.close() }
  snapshot() {
    return { scope: 'application-layer-simulation', paused: this.paused, closed: this.closed, port: this.port, tcpConnections: this.connections.size, udpFlows: this.flows.size, queues: this.queues.size, queuedBytes: this.queuedBytes, scheduledTimers: [...this.queues].filter(queue => queue.timer).length, ...this.counters }
  }
  async close() {
    if (this.closed) return
    this.closed = true; this.disconnect()
    if (this.idleTimer) clearInterval(this.idleTimer)
    this.idleTimer = null
    const actions = []
    if (this.tcp) actions.push(new Promise(resolve => { try { this.tcp.close(resolve) } catch { resolve() } }))
    if (this.udp) actions.push(new Promise(resolve => { try { this.udp.close(resolve) } catch { resolve() } }))
    await Promise.all(actions)
  }
}

export function parseArgs(args) {
  const mapping = { 'target-host': 'targetHost', 'target-port': 'targetPort', 'listen-port': 'listenPort', 'rtt-ms': 'rttMs', 'jitter-ms': 'jitterMs', mbps: 'mbps', 'udp-loss-percent': 'udpLossPercent', 'udp-burst-length': 'udpBurstLength', seed: 'seed', transport: 'transport', 'max-connections': 'maxConnections', 'max-udp-flows': 'maxUdpFlows', 'max-queue-bytes': 'maxQueueBytes', 'max-total-queued-bytes': 'maxTotalQueuedBytes', 'udp-idle-ms': 'udpIdleMs' }
  const values = {}
  for (let index = 0; index < args.length; index++) {
    if (args[index] === '--allow-remote') { values.allowRemote = true; continue }
    const name = args[index].replace(/^--/, ''), mapped = mapping[name]
    if (!args[index].startsWith('--') || !mapped || index + 1 >= args.length) throw new Error('invalid-argument')
    const value = args[++index]
    values[mapped] = ['targetHost', 'transport'].includes(mapped) ? value : Number(value)
  }
  return normalizeOptions(values)
}

async function main() {
  if (process.argv.includes('--help')) {
    console.log('Usage: node weaknet.mjs --target-host 127.0.0.1 --target-port 3389 --listen-port 13389 --rtt-ms 250 --jitter-ms 20 --mbps 5 --udp-loss-percent 1 --udp-burst-length 3 --seed 7 --transport both [--allow-remote]\nInteractive commands: status, pause, resume, disconnect, quit. Binds 127.0.0.1 only. TCP bytes are never dropped. Application-layer simulation; not an RDP benchmark.')
    return
  }
  const proxy = new WeakNetworkProxy(parseArgs(process.argv.slice(2)))
  const address = await proxy.start()
  console.log(JSON.stringify({ type: 'listening', scope: 'application-layer-simulation', host: address.host, port: address.port, rdpPerformanceMeasured: false }))
  const input = createInterface({ input: process.stdin, terminal: false })
  let exiting = false
  const stop = async () => {
    if (exiting) return
    exiting = true; input.close(); process.stdin.destroy(); await proxy.close()
    console.log(JSON.stringify({ type: 'closed', ...proxy.snapshot() }))
  }
  input.on('line', line => {
    switch (line.trim()) {
      case 'pause': proxy.pause(); break
      case 'resume': proxy.resume(); break
      case 'disconnect': proxy.disconnect(); break
      case 'quit': void stop(); return
      case 'status': break
      default: console.log(JSON.stringify({ type: 'error', code: 'unknown-control-command' })); return
    }
    console.log(JSON.stringify({ type: 'status', command: line.trim(), ...proxy.snapshot() }))
  })
  input.on('close', () => { void stop() })
  process.once('SIGINT', () => { void stop() }); process.once('SIGTERM', () => { void stop() })
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(error => { console.error(JSON.stringify({ type: 'error', code: /^[a-z0-9-]+$/.test(error.message) ? error.message : 'proxy-start-failed' })); process.exitCode = 1 })
