'use strict'
const {Client} = require('ssh2')
const {SFTP} = require('ssh2/lib/protocol/SFTP')
const {randomUUID} = require('node:crypto')
const {Duplex, PassThrough} = require('node:stream')
const {relay} = require('electron')

// Preserve the stream contract used by SshSessions and the shared operations.
// Read credits are returned on consumption, including after a terminal pause.
class Channel extends Duplex {
  constructor(send) {
    super({autoDestroy:false, emitClose:false, readableHighWaterMark:32768})
    this.stderr = new PassThrough({highWaterMark:32768})
    this.send = send
    this.held = 0
    this.finishedRemote = false
    this.resize = Promise.resolve()
  }
  ack() { void this.send('ack').catch(()=>{}) }
  receive(event, data) {
    if (this.destroyed) return
    const bytes = Buffer.from(data,'base64')
    if (event === 'stderr') this.stderr.write(bytes, () => this.ack())
    else if (this.push(bytes)) this.ack()
    else this.held++
  }
  _read() {
    while (this.held) { this.held--; this.ack() }
  }
  _write(bytes, encoding, done) {
    this.writeChunks(bytes).then(()=>done(),done)
  }
  async writeChunks(bytes) {
    // Some operation bodies exceed one native packet. Preserve backpressure
    // and complete the caller's write only after the final chunk.
    for (let offset=0;offset<bytes.length;offset+=65536) {
      if (this.destroyed) throw Error('SSH 通道已关闭')
      await this.send('write',{data:bytes.toString('base64',offset,offset+65536)})
    }
  }
  _final(done) { this.send('eof').then(()=>done(),done) }
  _destroy(error, done) {
    if (!this.finishedRemote) void this.send('drop').catch(()=>{})
    done(error)
  }
  setWindow(rows,cols) {
    this.resize = this.resize.then(()=>this.send('resize',{rows,cols})).catch(()=>{})
  }
  finishRemote(code) {
    if (this.finishedRemote) return
    this.finishedRemote = true
    this.stderr.end()
    this.push(null)
    this.emit('close',code<0 ? null : code)
    this.destroy()
  }
}

// Use the existing pinned ssh2 1.17.0 SFTP codec and file APIs on the Go
// subsystem. A write replenishes the protocol window only after Go accepts it.
function attachSFTP(channel, version, callback) {
  const outgoing = {id:0, state:'open', window:256*1024, packetSize:32768}
  const protocol = {
    _remoteIdentRaw:version,
    channelClose() { channel.destroy() },
    channelData(_,bytes) {
      channel.write(bytes,error=>{
        if (error || channel.destroyed) return
        outgoing.window += bytes.length
        if (sftp._waitWindow) {
          sftp._waitWindow = false
          sftp._chunkcb?.()
        }
      })
    }
  }
  const sftp = new SFTP({_protocol:protocol},{type:'session',incoming:{},outgoing})
  function finish(error) {
    const done = callback
    callback = null
    done?.(error,error?undefined:sftp)
  }
  sftp.once('ready',()=>finish())
  sftp.on('error',finish)
  channel.on('data',bytes=>{
    try { sftp.push(bytes) } catch { channel.destroy() }
  })
  channel.on('error',()=>channel.destroy())
  channel.on('close',()=>{
    outgoing.state = 'closed'
    sftp.push(null)
    sftp.emit('close')
    finish(Error('SFTP 通道已关闭'))
  })
  sftp._init()
}

exports.Client = class DesktopClient extends Client {
  connect(config) {
    // Software and hardware agents have additional forwarding and signing
    // rules. Choose once before dialing, never retry failed auth on another stack.
    if (config.agent || config.privateKey || config.authHandler ||
        typeof config.password !== 'string' || typeof config.hostVerifier !== 'function') {
      return super.connect(config)
    }
    this.peer = randomUUID()
    this.streams = new Map()
    this.verify = config.hostVerifier
    this.secret = Buffer.from(config.password)
    config.registerAuthCleanup?.(()=>this.clearSecret())
    this.receive = packet => this.onPacket(packet)
    relay.on(this.peer,this.receive)
    this.send('start',{host:config.host,port:config.port,user:config.username}).catch(()=>this.fail())
    return this
  }
  clearSecret() {
    this.secret?.fill(0)
    this.secret = undefined
    this.verify = undefined
  }
  send(action, fields) { return relay.command('ssh-'+action,{id:this.peer,...fields}) }
  fail(code) {
    if (this.stopped) return
    const reason = {auth:{level:'client-authentication'},dns:{code:'ENOTFOUND'},
      timeout:{level:'client-timeout'},refused:{code:'ECONNREFUSED'}}[code]
    this.emit('error',Object.assign(Error('SSH 连接失败'),reason))
    this.destroy()
  }
  onPacket({event,stream,data}) {
    if (this.stopped) return
    switch(event) {
      case 'verify':
        if (!this.verify) return this.destroy()
        this.verify(Buffer.from(data,'base64'),allowed=>{
          if (this.stopped) return
          if (!allowed || !this.secret) return this.destroy()
          this.send('approve',{data:this.secret.toString('base64')}).catch(()=>this.fail())
          this.clearSecret()
        })
        return
      case 'ready':
        this.clearSecret()
        this.version = data
        this.emit('ready')
        return
      case 'failure': return this.fail(data)
      case 'closed': return this.finish()
    }
    const entry = this.streams.get(stream)
    if (!entry) return
    if (event === 'opened') {
      entry.opened = true
      entry.callback(undefined,entry.channel)
    } else if (event === 'exit') {
      this.closeStream(stream,data)
    } else if (event === 'stdout' || event === 'stderr') {
      entry.channel.receive(event,data)
    }
  }
  open(kind, fields, callback) {
    if (this.stopped) return callback(Error('SSH 连接已关闭'))
    const stream = randomUUID()
    const send = (action,params) => this.send(action,{stream,...params})
    const channel = new Channel(send)
    this.streams.set(stream,{channel,callback})
    send('open',{kind,...fields}).catch(()=>this.closeStream(stream,-1))
  }
  closeStream(id,code) {
    const entry = this.streams.get(id)
    if (!entry) return
    this.streams.delete(id)
    if (entry.opened) entry.channel.finishRemote(code)
    else entry.callback(Error('无法打开 SSH 通道'))
  }
  shell(pty,callback) {
    if (!this.peer) return super.shell(...arguments)
    this.open('shell',{rows:pty.rows,cols:pty.cols},callback)
    return this
  }
  exec(command,callback) {
    if (!this.peer) return super.exec(...arguments)
    this.open('exec',{command},callback)
    return this
  }
  sftp(callback) {
    if (!this.peer) return super.sftp(callback)
    this.open('sftp',{},(error,channel)=>{
      if (error) return callback(error)
      attachSFTP(channel,this.version,callback)
    })
    return this
  }
  finish() {
    if (this.stopped) return
    this.stopped = true
    this.clearSecret()
    relay.removeListener(this.peer,this.receive)
    for (const id of this.streams.keys()) this.closeStream(id,-1)
    this.emit('close')
  }
  destroy() {
    if (!this.peer) return super.destroy()
    if (!this.stopped) void this.send('close').catch(()=>{})
    this.finish()
    return this
  }
  end() { return this.peer ? this.destroy() : super.end() }
}
