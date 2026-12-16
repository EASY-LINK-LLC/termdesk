'use strict'
const {Writable, PassThrough} = require('node:stream')
const {EventEmitter} = require('node:events')
const {randomUUID} = require('node:crypto')
const {basename} = require('node:path')

// The host chooses the executable, arguments and lifetime. A Writable keeps
// each session's writes ordered, including the initial connect and its EOF.
function start(kind, relay) {
  const id = randomUUID()
  const child = Object.assign(new EventEmitter(), {
    stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null
  })
  const command = (action, fields = {}) => relay.command(kind+'-'+action, {id, ...fields})
  let done = false
  const ready = command('start')
  const afterStart = (action, fields, next) => {
    ready.then(() => {
      if (!done) return command(action, fields())
    }).then(() => next(), () => {
      if (!done) child.kill()
      next(Error('服务连接失败'))
    })
  }
  child.stdin = new Writable({
    write(chunk, encoding, next) { afterStart('write', () => ({data:chunk.toString('base64')}), next) },
    final(next) { afterStart('end', () => ({}), next) }
  })
  function finish(code, error) {
    if (done) return
    done = true
    relay.removeListener(id, onPacket)
    child.exitCode = code
    child.stdout.end()
    child.stderr.end()
    child.stdin.destroy()
    if (error) child.emit('error', error)
    child.emit('close', code, child.signalCode)
  }
  function onPacket(packet) {
    if (packet.stream === 'exit') return finish(packet.ok ? 0 : 1)
    const stream = packet.stream === 'out' ? child.stdout : child.stderr
    stream.write(Buffer.from(packet.data, 'base64'))
  }
  relay.on(id, onPacket)
  child.kill = () => {
    if (done) return false
    child.signalCode = 'SIGKILL'
    ready.then(() => command('cancel')).catch(() => {})
    finish(null)
    return true
  }
  ready.catch(() => finish(1, Error('无法连接系统服务')))
  return child
}

exports.spawnRdp = (relay = require('electron').relay) => start('rdphost', relay)

// Only the Windows fido.ts bundle uses this execFile implementation.
exports.execFile = function execFile(file, args, options, callback, relay = require('electron').relay) {
  if (basename(file) !== 'termdesk-yubikey.exe' || args.length !== 1 || args[0] !== '--client') throw Error('无效的硬件服务')
  const child = start('fido', relay)
  const output = []
  let size = 0, failure
  const timer = setTimeout(child.kill, options.timeout)
  options.signal?.addEventListener('abort', child.kill, {once:true})
  if (options.signal?.aborted) queueMicrotask(child.kill)
  for (const stream of [child.stdout, child.stderr]) stream.on('data', bytes => {
    size += bytes.length
    if (size > options.maxBuffer) child.kill()
    else if (stream === child.stdout) output.push(bytes)
  })
  child.once('error', error => { failure = error })
  child.once('close', code => {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', child.kill)
    if (code !== 0 && !failure) failure = Object.assign(Error('硬件操作中断'), {killed:!!child.signalCode})
    const bytes = Buffer.concat(output)
    try { callback(failure || null, bytes.toString('utf8'), '') }
    finally {
      bytes.fill(0)
      for (const part of output) part.fill(0)
    }
  })
  return child
}
