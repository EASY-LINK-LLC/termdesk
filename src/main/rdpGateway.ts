import { lookup } from 'node:dns/promises'
import { createHash } from 'node:crypto'
import { createServer, createConnection, type Socket } from 'node:net'
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2'
import { validGatewayFingerprint } from '../shared/rdpKeys'

export function gatewayIdentity(address: string, port: number, username: string, domain = '') {
  return createHash('sha256').update(JSON.stringify([address.trim().toLowerCase(),port,username.toLowerCase(),domain.toLowerCase()])).digest('hex')
}

function hostFingerprint(key: Buffer) {
  return 'SHA256:' + createHash('sha256').update(key).digest('base64').replace(/=+$/, '')
}

export async function readGatewayFingerprint(address: string, port: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const client = new Client()
  const stop = () => { client.destroy() }
  signal.addEventListener('abort', stop, { once: true })
  try {
    return await new Promise<string>((resolve, reject) => {
      const failed = () => reject(new Error('无法读取网关指纹，请检查网关服务和安全端口'))
      client.on('error', failed).once('close', failed)
      client.connect({
        host: address.replace(/^\[|\]$/g, ''), port, username: 'termdesk', readyTimeout: 10000,
        hostVerifier: (key: Buffer) => {
          resolve(hostFingerprint(key))
          return false // Discovery stops at key exchange, before authentication.
        }
      })
    })
  } finally {
    signal.removeEventListener('abort', stop)
    stop()
  }
}

export async function gatewayTunnel(address: string, port: number, fingerprint: string, auth: ConnectConfig, signal: AbortSignal) {
  if (!validGatewayFingerprint(fingerprint)) throw new Error('请先核对网关指纹')
  signal.throwIfAborted()
  const client = new Client()
  const server = createServer()
  let socket: Socket | undefined, stream: ClientChannel | undefined, closed = false, mismatch = false
  const close = () => {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', close)
    server.close()
    socket?.destroy()
    stream?.destroy()
    client.destroy()
  }
  client.on('error',close).on('close',close)
  signal.addEventListener('abort',close,{once:true})
  try {
    await new Promise<void>((resolve,reject) => {
      client.once('ready',resolve)
      client.once('error',() => reject(new Error(mismatch ? '网关指纹不匹配，连接已取消' : '网关密钥认证失败，请检查密钥、PIN 和网关地址')))
      client.once('close',() => reject(new Error('网关连接已关闭')))
      client.connect({...auth,host:address.replace(/^\[|\]$/g,''),port,username:'termdesk',readyTimeout:100000,
        keepaliveInterval:15000,hostVerifier:(key:Buffer) => {
          mismatch = hostFingerprint(key) !== fingerprint
          return !mismatch
        }})
    })
    const subsystem = (name: string) => new Promise<ClientChannel>((resolve,reject) =>
      client.subsys('termdesk-'+name,(err,ch) => err ? reject(new Error(name==='configure'?'网关未接受在线配置，可先更新远端网关':'网关拒绝了请求，请检查服务状态')) : resolve(ch)))
    const exchange = async (name:string, data?:unknown) => {
      const channel = await subsystem(name)
      if(data !== undefined) channel.end(JSON.stringify(data))
      const chunks: Buffer[] = []
      const timer = setTimeout(() => channel.destroy(),35000)
      try {
        let bytes = 0
        for await (const chunk of channel) {
          bytes += chunk.length
          if (bytes > 4096) throw new Error('网关响应超过限制')
          chunks.push(chunk)
        }
        const result = JSON.parse(Buffer.concat(chunks).toString())
        if (result.error) throw new Error(String(result.error))
        return result
      } finally { clearTimeout(timer);channel.destroy() }
    }
    stream = await subsystem('rdp')
    stream.on('error',close).on('close',close)
    server.once('connection',peer => {
      if (socket || closed) { peer.destroy(); return }
      socket = peer
      server.close()
      peer.on('error',close).on('close',close)
      peer.pipe(stream!).pipe(peer)
    })
    server.on('error',close)
    await new Promise<void>((resolve,reject) => {
      server.once('error',reject)
      server.listen(0,process.platform==='win32'?'127.0.0.2':'127.0.0.1',resolve)
    })
    const local = server.address()
    if (!local || typeof local === 'string' || closed) throw new Error('无法启动本地 RDP 通道')
    return {
      port:local.port, gatewayPort:port, close,
      async policy(restrict:boolean) {
        const result=await exchange(restrict ? 'close-password' : 'status')
        if(typeof result.closed!=='boolean') throw new Error('无法确认服务器防火墙状态')
        return result.closed as boolean
      },
      async configure(port:number,keys:string[]) {
        if((await exchange('configure',{port,keys})).saved!==true) throw new Error('网关未确认配置')
      },
      async confirmPort() {
        if((await exchange('confirm-port')).saved!==true) throw new Error('网关未确认新端口')
      }
    }
  } catch (error) { close(); throw error }
}

// Probe the original endpoint, including any upstream port mapping, without sending credentials.
export async function directPortBlocked(address: string, port: number) {
  const records = await lookup(address.replace(/^\[|\]$/g,''), { all:true })
  if (!records.length) throw new Error('无法解析原 RDP 地址')
  const probes = await Promise.all(records.map(record => new Promise<boolean>((resolve,reject) => {
    const socket = createConnection({host:record.address,family:record.family,port})
    socket.setTimeout(4500)
    socket.once('connect',() => { socket.destroy();resolve(false) })
    socket.once('timeout',() => { socket.destroy();resolve(true) })
    socket.once('error',(e: NodeJS.ErrnoException) => {
      socket.destroy()
      if (e.code === 'ECONNREFUSED' || e.code === 'ETIMEDOUT') resolve(true)
      else reject(new Error('无法核实原 RDP 入口，请检查网络'))
    })
  })))
  return probes.every(blocked=>blocked)
}
