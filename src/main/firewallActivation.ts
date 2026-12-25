import { isIP } from 'node:net'
import { Client } from 'ssh2'
import type { Host } from '../shared/model'
import { execute } from './linuxAccount'

// su - may discard the original SSH environment. Read it on this connection's exec channel.
export async function sshConnectionEnvironment(client:Client, migratedPort?:number) {
  const {code,output} = await execute(client,'printf "%s" "$SSH_CONNECTION"',Buffer.alloc(0))
  const [peer,srcPort,local,dstPort,...extra] = output.trim().split(/\s+/)
  const validIP = (s:string) => !!isIP(s) && /^[a-f\d:.]+$/i.test(s)
  const validPort = (s:string) => /^\d{1,5}$/.test(s) && +s > 0 && +s <= 65535
  if (code || extra.length || !validIP(peer) || !validIP(local) || !validPort(srcPort) || !validPort(dstPort))
    throw new Error('无法确认服务器看到的 SSH 来源和端口')
  return `export SSH_CONNECTION='${peer} ${srcPort} ${local} ${migratedPort ?? dstPort}'`
}

export async function confirmFirewallConnection(client:Client, host:Host, expectedKey:Buffer, token:string, signal:AbortSignal) {
  signal.throwIfAborted()
  await new Promise<void>((resolve,reject)=>{
    const probe = new Client()
    let verified = false, finished = false
    function finish(ok:boolean) {
      if (finished) return
      finished = true
      clearTimeout(timer)
      signal.removeEventListener('abort',cancel)
      probe.destroy()
      if (ok) resolve()
      else reject(new Error('新的 SSH 连接未通过主机指纹验证，远端将在启用后 75 秒自动关闭防火墙'))
    }
    const cancel = () => finish(false)
    const timer = setTimeout(cancel,12000)
    signal.addEventListener('abort',cancel,{once:true})
    probe.once('handshake',()=>finish(verified))
    probe.on('error',cancel).once('close',cancel)
    probe.connect({host:host.address,port:host.port,username:host.username,readyTimeout:10000,
      hostVerifier:(key:Buffer)=>{verified = expectedKey.equals(key);return verified}})
  })
  signal.throwIfAborted()
  const confirm = 'import socket,sys; s=socket.socket(socket.AF_UNIX); s.settimeout(5); s.connect(chr(0)+"termdesk-firewall-activation"); s.sendall(sys.stdin.buffer.read()+b"\\n"); sys.exit(0 if s.recv(16)==b"confirmed" else 1)'
  const {code} = await execute(client,`exec python3 -I -c '${confirm}'`,Buffer.from(token),128,8000)
  if (code) throw new Error('SSH 已连通，但未收到远端确认，请稍后刷新防火墙状态')
}
