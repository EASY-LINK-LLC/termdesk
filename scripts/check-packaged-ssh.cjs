const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { createRequire } = require('node:module')
const { Duplex } = require('node:stream')
const { generateKeyPairSync } = require('node:crypto')
const net = require('node:net')

// Run with the release's Electron Node runtime and its app.asar path:
// ELECTRON_RUN_AS_NODE=1 <TermDesk executable> scripts/check-packaged-ssh.cjs <app.asar>
// Uses generated test credentials and connected in-memory Duplex streams only.
if (!process.versions.electron || process.argv.length !== 3) {
  console.error('Usage: ELECTRON_RUN_AS_NODE=1 <TermDesk executable> scripts/check-packaged-ssh.cjs <app.asar>')
  process.exit(1)
}
let networkAttempts = 0
const rejectNetwork = () => { networkAttempts++; throw new Error('Real network access is forbidden in the release smoke test') }
net.Socket.prototype.connect = rejectNetwork
net.Server.prototype.listen = rejectNetwork
net.connect = rejectNetwork
net.createConnection = rejectNetwork

const archive = path.resolve(process.argv[2])
const packagedRequire = createRequire(path.join(archive, 'package.json'))
const sshPath = packagedRequire.resolve('ssh2')
assert.ok(sshPath.startsWith(archive + path.sep), 'ssh2 must resolve inside the packaged archive')
assert.equal(fs.existsSync(path.join(archive, 'node_modules/cpu-features/build/Release/cpufeatures.node')), false)
assert.equal(fs.existsSync(path.join(archive, 'node_modules/ssh2/lib/protocol/crypto/build/Release/sshcrypto.node')), false)
assert.equal(packagedRequire('ssh2/lib/protocol/crypto.js').bindingAvailable, false)
const { Client, Server, utils } = packagedRequire('ssh2')

function pair() {
  let a, b
  a = new Duplex({ read() {}, write(chunk, _encoding, done) { setImmediate(() => { if (!b.destroyed) b.push(Buffer.from(chunk)); done() }) }, final(done) { b.push(null); done() } })
  b = new Duplex({ read() {}, write(chunk, _encoding, done) { setImmediate(() => { if (!a.destroyed) a.push(Buffer.from(chunk)); done() }) }, final(done) { a.push(null); done() } })
  return [a, b]
}
function waitFor(check, description, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const start = Date.now()
    const poll = () => {
      if (check()) return resolve()
      if (Date.now() - start > timeout) return reject(new Error('Timed out: ' + description))
      setTimeout(poll, 10)
    }
    poll()
  })
}
function keys(encrypted = false) {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem', ...(encrypted ? { cipher: 'aes-256-cbc', passphrase: 'release-key-test-only' } : {}) },
    publicKeyEncoding: { type: 'pkcs1', format: 'pem' }
  })
}
const hostKeys = keys()
const hostPublic = utils.parseKey(hostKeys.privateKey).getPublicSSH()

async function scenario(mode) {
  const [clientSocket, serverSocket] = pair()
  const clientKeys = keys(mode === 'encrypted-key')
  const parsed = utils.parseKey(clientKeys.privateKey, mode === 'encrypted-key' ? 'release-key-test-only' : undefined)
  assert.ok(!(parsed instanceof Error) && !Array.isArray(parsed))
  const windows = []
  const connections = []
  let connected = false, cipher
  const server = new Server({ hostKeys: [hostKeys.privateKey] }, connection => {
    connections.push(connection)
    connection.on('error', () => {})
    connection.on('authentication', context => {
      if (context.method === 'password' && context.username === 'release-smoke' && context.password === 'release-password-test-only') context.accept()
      else if (context.method === 'publickey' && context.username === 'release-smoke' && context.key.data.equals(parsed.getPublicSSH()) && (!context.signature || parsed.verify(context.blob, context.signature, context.hashAlgo) === true)) context.accept()
      else context.reject()
    })
    connection.on('ready', () => connection.on('session', accept => {
      const session = accept()
      session.on('pty', (ok, _no, info) => { windows.push([info.cols, info.rows]); ok?.() })
      session.on('window-change', (ok, _no, info) => { windows.push([info.cols, info.rows]); ok?.() })
      session.on('shell', acceptShell => {
        const channel = acceptShell()
        channel.on('error', () => {})
        channel.write('\x1b[32mSSH 发布包测试\x1b[0m\r\n')
        channel.on('data', data => channel.write(data))
      })
    }))
  })
  server.on('error', () => {})
  server.injectSocket(serverSocket)
  const client = new Client()
  client.on('error', () => {})
  client.on('handshake', algorithms => { cipher = algorithms.cs.cipher })
  client.on('ready', () => { connected = true })
  let timer
  const ready = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('Handshake timeout')), 10000)
    client.once('ready', () => { clearTimeout(timer); resolve() })
    client.once('error', error => { clearTimeout(timer); reject(error) })
  })
  try {
    client.connect({
      host: 'memory-only.invalid', port: 22, sock: clientSocket,
      username: 'release-smoke', readyTimeout: 10000,
      hostVerifier: key => key.equals(hostPublic),
      ...(mode === 'key' || mode === 'encrypted-key'
        ? { privateKey: clientKeys.privateKey, ...(mode === 'encrypted-key' ? { passphrase: 'release-key-test-only' } : {}) }
        : { password: mode === 'bad-password' ? 'wrong-test-only' : 'release-password-test-only' })
    })
    if (mode === 'bad-password') {
      await assert.rejects(ready, /authentication methods failed/i)
      assert.equal(connected, false)
      console.log('PASS bad-password: authentication rejected')
      return
    }
    await ready
    const channel = await new Promise((resolve, reject) => client.shell({ term: 'xterm-256color', cols: 120, rows: 40 }, (error, value) => error ? reject(error) : resolve(value)))
    channel.on('error', () => {})
    const chunks = []
    channel.on('data', data => chunks.push(Buffer.from(data)))
    const output = () => Buffer.concat(chunks).toString('utf8')
    await waitFor(() => output().includes('SSH 发布包测试'), 'Chinese server greeting')
    channel.write('中文输入回显\r')
    await waitFor(() => output().includes('中文输入回显'), 'Chinese shell echo')
    channel.setWindow(30, 90, 0, 0)
    await waitFor(() => windows.some(([cols, rows]) => cols === 90 && rows === 30), 'window resize')
    assert.ok(windows.some(([cols, rows]) => cols === 120 && rows === 40), 'initial PTY dimensions')
    assert.equal(connected, true)
    console.log(`PASS ${mode}: real SSH handshake, ${cipher}, Chinese greeting/echo, PTY 120×40→90×30`)
  } finally {
    clearTimeout(timer)
    client.end()
    for (const connection of connections) connection.end()
    clientSocket.destroy()
    serverSocket.destroy()
    server.close()
  }
}

;(async () => {
  console.log(`Runtime: Electron ${process.versions.electron}, Node ${process.versions.node}, ${process.platform}/${process.arch}`)
  console.log(`Packaged ssh2: ${sshPath}`)
  console.log('Native crypto/cpu binaries absent; ssh2 bindingAvailable=false')
  for (const mode of ['password', 'key', 'encrypted-key', 'bad-password']) await scenario(mode)
  assert.equal(networkAttempts, 0)
  console.log('PASS all four packaged pure-JS SSH scenarios; real network attempts=0; all keys generated in memory')
})().catch(error => { console.error(error); process.exitCode = 1 })
