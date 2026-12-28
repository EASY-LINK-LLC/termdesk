import { execFile } from 'node:child_process'
import { Resolver } from 'node:dns/promises'
import { connect, isIP } from 'node:net'
import { join } from 'node:path'
import { connect as secureConnect, type TLSSocket } from 'node:tls'
import { domainToASCII } from 'node:url'
import { promisify } from 'node:util'
import WebSocket from 'ws'
import { probes, type Probe, type SocketUpdate, type ToolFields } from '../shared/toolbox'

const execute = promisify(execFile)
const windows = process.platform === 'win32'
function hostName(value: string, dns = false) {
  if (!value || value.length > 253 || /[\s/\\@?#%]/.test(value)) throw Error('请输入单个域名或 IP 地址')
  if (isIP(value)) return value
  if (value.includes(':')) throw Error('请在单独的端口栏输入端口')
  const name = domainToASCII(value).replace(/\.$/, '')
  const validLabel = dns
    ? /^[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?$/i
    : /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i
  if (!name.split('.').every((label) => validLabel.test(label))) throw Error('无效的主机名')
  return name
}
function portNumber(value: string) {
  if (!/^\d{1,5}$/.test(value) || +value < 1 || +value > 65535) throw Error('端口范围为 1–65535')
  return +value
}
function destination(value: string, protocols: string[]) {
  if (!value || value.length > 4096 || !URL.canParse(value)) throw Error('请输入完整地址')
  const url = new URL(value)
  if (!protocols.includes(url.protocol) || url.username || url.password)
    throw Error('协议不正确或地址含有登录凭据')
  return url
}

async function systemTool(name: string, args: string[], signal: AbortSignal) {
  try {
    const executable = windows ? join(process.env.SystemRoot || 'C:\\Windows', 'System32', name) : name
    const { stdout } = await execute(executable, args, { windowsHide: true, signal, maxBuffer: 2 * 1024 * 1024 })
    return stdout.trim()
  } catch (error) {
    const e = error as { code?: string | number; stdout?: string; stderr?: string }
    if (e.code === 'ENOENT') throw Error('系统未安装 ' + name)
    if (typeof e.code === 'number' && e.stdout?.trim()) return [e.stdout, e.stderr].join('\n').trim()
    if (e.code === 1 && name.endsWith('lsof') && !e.stderr) return ''
    throw Error(e.stderr?.trim() || '无法运行系统工具，请检查权限')
  }
}
async function portOwner(port: number, signal: AbortSignal) {
  let output: string
  if (windows) {
    const rows = await systemTool('netstat.exe', ['-ano'], signal)
    output = rows
      .split(/\r?\n/)
      .filter((row) =>
        row
          .trim()
          .split(/\s+/)[1]
          ?.endsWith(':' + port),
      )
      .join('\n')
    if (output) output = '协议    本地地址    远程地址    状态    PID\n' + output
  } else if (process.platform === 'darwin') {
    output = await systemTool('/usr/sbin/lsof', ['-nP', '-i:' + port], signal)
    // A listening TCP endpoint is followed by "(LISTEN)". Ignore peer ports.
    output = output
      .split('\n')
      .filter(
        (row, i) =>
          i === 0 ||
          row
            .split('->')[0]
            .trim()
            .split(/\s+/)
            .some((word) => word.endsWith(':' + port)),
      )
      .join('\n')
    if (!output.includes('\n')) output = ''
  } else output = await systemTool('ss', ['-H', '-antup', 'sport = :' + port], signal)
  return output || '未找到占用此端口的可见进程'
}
function handshake(host: string, port: number, tls: boolean, signal: AbortSignal) {
  return new Promise<string>((resolve, reject) => {
    // Only inspect the certificate. Never send application data on this connection.
    const socket = tls
      ? secureConnect({ host, port, servername: isIP(host) ? undefined : host, rejectUnauthorized: false })
      : connect({ host, port })
    const abort = () => socket.destroy(new Error('已停止'))
    signal.addEventListener('abort', abort, { once: true })
    socket.once('error', reject)
    socket.once('close', () => {
      signal.removeEventListener('abort', abort)
      reject(Error('连接提前关闭'))
    })
    socket.once(tls ? 'secureConnect' : 'connect', () => {
      try {
        const address = socket.remoteAddress + ' : ' + port
        if (!tls) return resolve('TCP 连接成功\n' + address)
        const client = socket as TLSSocket
        const cert = client.getPeerCertificate()
        resolve(
          [
            address,
            client.getProtocol(),
            client.authorized ? '证书验证通过' : '未通过验证 · ' + client.authorizationError,
            '域名  ' + (cert.subjectaltname || cert.subject?.CN || '—'),
            '签发者  ' + (cert.issuer?.CN || cert.issuer?.O || '—'),
            '生效  ' + cert.valid_from,
            '到期  ' + cert.valid_to,
            'SHA-256  ' + cert.fingerprint256,
          ].join('\n'),
        )
      } catch (error) {
        reject(error)
      } finally {
        socket.destroy()
      }
    })
  })
}
async function diagnose(kind: Probe, fields: ToolFields, signal: AbortSignal) {
  if (kind === 'port') return portOwner(portNumber(fields.port), signal)
  if (kind === 'http') {
    const url = destination(fields.target, ['http:', 'https:'])
    const response = await fetch(url, {
      signal,
      redirect: 'manual',
      credentials: 'omit',
      method: fields.method === 'GET' ? 'GET' : 'HEAD',
    })
    await response.body?.cancel()
    return [
      'HTTP ' + response.status + ' ' + response.statusText,
      ...Array.from(response.headers, ([k, v]) => k + ': ' + v),
    ].join('\n')
  }
  const host = hostName(fields.target.trim(), kind === 'dns')
  if (kind === 'tcp' || kind === 'tls') return handshake(host, portNumber(fields.port), kind === 'tls', signal)
  if (kind === 'dns') {
    const resolver = new Resolver({ timeout: 3500, tries: 2 })
    signal.addEventListener('abort', () => resolver.cancel(), { once: true })
    const type = fields.record
    if (!['A', 'AAAA', 'MX', 'TXT', 'CNAME', 'NS', 'SOA', 'SRV', 'PTR'].includes(type))
      throw Error('无效记录类型')
    const result = type === 'PTR' ? await resolver.reverse(host) : await resolver.resolve(host, type)
    return JSON.stringify(result, null, 2)
  }
  const v6 = isIP(host) === 6
  if (kind === 'ping') {
    if (windows) return systemTool('ping.exe', ['-n', '4', host], signal)
    if (process.platform === 'darwin')
      return systemTool(v6 ? '/sbin/ping6' : '/sbin/ping', ['-c', '4', host], signal)
    return systemTool('ping', ['-c', '4', host], signal)
  }
  if (windows) return systemTool('tracert.exe', ['-d', '-w', '1000', '-h', '20', host], signal)
  const trace = process.platform === 'darwin' ? '/usr/sbin/traceroute' : 'traceroute'
  return systemTool(trace + (v6 ? '6' : ''), ['-n', '-q', '1', '-w', '1', '-m', '20', host], signal)
}

export class ToolSession {
  private active?: AbortController
  private socket?: WebSocket
  constructor(private emit: (message: SocketUpdate) => void) {}
  async probe(kind: Probe, fields: ToolFields) {
    if (!probes.includes(kind) || !fields || this.active) throw Error('请检查工具类型或等待当前检测结束')
    const current = (this.active = new AbortController())
    const timeout = AbortSignal.timeout(kind === 'trace' ? 30000 : 12000)
    const signal = AbortSignal.any([current.signal, timeout])
    const start = performance.now()
    try {
      const result = await diagnose(kind, fields, signal)
      signal.throwIfAborted()
      return result + '\n\n耗时 ' + Math.round(performance.now() - start) + ' ms'
    } catch (error) {
      if (signal.aborted) throw Error(timeout.aborted ? '检测超时' : '检测已取消')
      throw error
    } finally {
      if (this.active === current) this.active = undefined
    }
  }
  cancel() {
    this.active?.abort()
    this.active = undefined
  }
  connect(address: string) {
    if (this.socket) throw Error('请先断开连接')
    const url = destination(address, ['ws:', 'wss:'])
    const ws = (this.socket = new WebSocket(url, {
      handshakeTimeout: 10000,
      maxPayload: 256 * 1024,
      perMessageDeflate: false,
    }))
    ws.on('open', () => {
      if (ws === this.socket) this.emit({ type: 'open', text: '已连接' })
    })
    ws.on('message', (data, binary) => {
      if (ws === this.socket)
        this.emit({ type: 'message', text: binary ? '二进制 · ' + data.toString('base64') : data.toString() })
    })
    ws.on('error', () => {
      if (ws === this.socket) this.emit({ type: 'error', text: 'WebSocket 连接失败，请检查地址、证书和服务状态' })
    })
    ws.on('close', (code) => {
      if (ws === this.socket) {
        this.socket = undefined
        this.emit({ type: 'close', text: '连接已关闭 · ' + code })
      }
    })
  }
  send(text: string) {
    if (this.socket?.readyState !== WebSocket.OPEN) throw Error('连接尚未打开')
    if (typeof text !== 'string' || Buffer.byteLength(text) > 262144 || this.socket.bufferedAmount > 524288)
      throw Error('消息过大或待发送消息过多')
    this.socket.send(text)
  }
  disconnect() {
    const socket = this.socket
    this.socket = undefined
    socket?.terminate()
  }
  dispose() {
    this.cancel()
    this.disconnect()
  }
}
