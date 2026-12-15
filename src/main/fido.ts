import { execFile } from 'node:child_process'
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { FidoRequest, FidoSnapshot } from '../shared/fido'
import type { StoredResidentCredential } from './fidoCredentials'
import { FidoPinRequired } from './fidoAgent'

type SigningReply = {matched:string} | {deviceReady:true} | {signature:string} | {pinRequired:true}
type DiscoveryStage = 'waiting'|'connecting'|'pcsc'|'hid'|'reading'
type DiscoveryProgress = (stage:DiscoveryStage)=>void
export type SubmitFidoPin = (request:FidoRequest)=>void
type PinPrompt = (serials:number[],submit:SubmitFidoPin)=>void

function validatePin(request:FidoRequest) {
  if (!request || !['read','create'].includes(request.action) || typeof request.pin !== 'string' || !request.pin || Buffer.byteLength(request.pin)>63)
    throw new Error('请输入有效的 FIDO2 PIN')
  if (request.action==='create' && (typeof request.name!=='string' || typeof request.username!=='string' || !request.username.trim() || [request.name,request.username].some(v=>Buffer.byteLength(v)>64)))
    throw new Error('请输入账号，名称与账号各最多 64 字节')
}

export function manageFido(action:FidoRequest['action'], root:string, runtime:string, signal:AbortSignal, onTouch:()=>void, onProgress:DiscoveryProgress, onPin:PinPrompt):Promise<FidoSnapshot> {
  if(action!=='read'&&action!=='create')throw new Error('无效的 YubiKey 操作')
  return runHelper({action},root,runtime,signal,onTouch,onProgress,(serials,submit)=>{
    onPin(serials,request=>{
      if(request?.action!==action)throw new Error('YubiKey 操作已改变')
      if(!serials.includes(request.serial))throw new Error('所选 YubiKey 已不可用，请重新选择')
      validatePin(request)
      const {serial,pin}=request
      submit(request.action==='read'?{action:'read',serial,pin}:{action:'create',serial,pin,name:request.name,username:request.username})
    })
  }).then(result=>{
    if (!result || !('entries' in result) || !Array.isArray(result.entries)) throw new Error('无法读取 YubiKey 返回的数据')
    return result
  })
}

export async function signFido(entry:StoredResidentCredential, pin:string|undefined, challenge:string, root:string, runtime:string, signal:AbortSignal, onTouch:()=>void) {
  const result=await runHelper({action:'sign',id:entry.id,handle:entry.handle,application:entry.application,publicKey:entry.publicKey,pin,challenge},root,runtime,signal,onTouch)
  if (result && 'pinRequired' in result && result.pinRequired) throw new FidoPinRequired()
  if (!result || !('signature' in result) || typeof result.signature!=='string') throw new Error('YubiKey 签名无效')
  const signature=Buffer.from(result.signature,'base64')
  if (signature.length<6 || signature.length>90) throw new Error('YubiKey 签名长度无效')
  return signature
}

export async function matchFido(entries:StoredResidentCredential[],pin:string|undefined,root:string,runtime:string,signal:AbortSignal) {
  const candidates=entries.map(({id,handle,application,requiresPin,deviceSerial})=>({id,handle,application,requiresPin,deviceSerial}))
  const result=await runHelper({action:'match',candidates,pin},root,runtime,signal,()=>{})
  if ('pinRequired' in result)throw new FidoPinRequired()
  const entry='matched' in result && entries.find(item=>item.id===result.matched)
  if(!entry)throw new Error('当前 YubiKey 未匹配这台主机的登录钥匙')
  return entry
}

export async function waitForFido(root:string,runtime:string,signal:AbortSignal) {
  const result=await runHelper({action:'detect'},root,runtime,signal,()=>{})
  if (!result || !('deviceReady' in result) || !result.deviceReady) throw new Error('未检测到 YubiKey')
}

// The installed Windows app only starts the unprivileged service client.
// Development builds and macOS run the local Python helper directly.
function resolveHelper(root: string, runtime: string) {
  const windows = process.platform === 'win32'
  const reader = join(root, 'windows_reader.py')
  if (windows && app.isPackaged) {
    const executable = join(root, 'termdesk-yubikey.exe')
    if (!existsSync(executable) || !existsSync(reader)) {
      throw new Error('内置 FIDO2 运行组件缺失，请重新安装 TermDesk')
    }
    return { executable, args: ['--client'], service: true }
  }

  const candidates = [join(runtime, windows ? 'Scripts/python.exe' : 'bin/python')]
  if (process.platform === 'darwin') {
    candidates.push('/opt/homebrew/opt/ykman/libexec/bin/python', '/usr/local/opt/ykman/libexec/bin/python')
  }
  const executable = candidates.find(path => existsSync(path))
  if (!executable || (windows && !existsSync(reader))) {
    throw new Error('缺少 FIDO2 运行组件，请按 TermDesk 凭据文档安装')
  }
  return { executable, args: ['-I', '-B', join(root, 'credentials.py')], service: false }
}

function parseDeviceList(line: string): number[] | undefined {
  try {
    const { serials } = JSON.parse(line)
    if (Array.isArray(serials) && serials.length > 0 &&
        serials.every(n => Number.isSafeInteger(n) && n > 0) &&
        new Set(serials).size === serials.length) return serials
  } catch {
    // Invalid device lists terminate this request without exposing helper output.
  }
}

let hardwareBusy = false
async function runHelper(request: object, root: string, runtime: string, signal: AbortSignal,
  onTouch: () => void, onProgress?: DiscoveryProgress, onPin?: PinPrompt): Promise<FidoSnapshot | SigningReply> {
  if (hardwareBusy) throw new Error('另一项 YubiKey 操作正在进行，请在完成后重试')
  const { executable, args, service } = resolveHelper(root, runtime)
  signal.throwIfAborted()
  hardwareBusy = true
  let probe: ReturnType<typeof setInterval> | undefined
  try {
    return await new Promise<FidoSnapshot | SigningReply>((resolve, reject) => {
      const child = execFile(executable, args, {
        signal, timeout: onPin ? 180000 : 90000, killSignal: 'SIGKILL',
        maxBuffer: 512 * 1024, encoding: 'utf8', windowsHide: true,
      }, (error, stdout, stderr) => {
        if (signal.aborted) return reject(new Error('已取消 YubiKey 操作'))
        if (error) {
          if (service && !error.killed) {
            return reject(new Error('TermDesk YubiKey 服务连接失败，请检查服务是否运行，并在本机已解锁的 Windows 桌面重试。'))
          }
          if (stderr.includes('ModuleNotFoundError') || stderr.includes('ImportError')) {
            return reject(new Error('FIDO2 运行组件不完整，请按凭据文档安装依赖'))
          }
          return reject(new Error('YubiKey 操作中断，请重新读取钥匙确认状态'))
        }
        try {
          // Device list updates precede the final, unterminated result.
          const reply = JSON.parse(stdout.slice(stdout.lastIndexOf('\n') + 1))
          if (reply.error) throw new Error(String(reply.error))
          resolve(reply.result)
        } catch (e) { reject(e) }
      })

      createInterface({input: child.stderr!}).on('line', line => {
        if (signal.aborted) return
        if (line === 'touch') onTouch()
        else if (line === 'connecting' || line === 'waiting' || line === 'reading' || line === 'pcsc' || line === 'hid') {
          onProgress?.(line)
        }
      })

      const input = child.stdin!
      input.on('error', () => {})
      function send(value: object, final: boolean) {
        const packet = Buffer.from(JSON.stringify(value) + '\n')
        const clear = () => { packet.fill(0) }
        // The service relay uses EOF as cancellation if the desktop exits.
        if (final && !service) input.end(packet, clear)
        else input.write(packet, clear)
      }

      if (onPin) {
        // stdout is private to this invocation. Never log the serial or the PIN.
        let current: number[] | undefined
        createInterface({input: child.stdout!}).on('line', line => {
          if (signal.aborted || !input.writable || !line.startsWith('{"serials":')) return
          const serials = parseDeviceList(line)
          if (!serials) { child.kill('SIGKILL'); return }
          current = serials
          probe ??= setInterval(() => {
            if (!signal.aborted && input.writable) send({check: true}, false)
          }, 1500)
          onPin(serials, fields => {
            if (current !== serials || signal.aborted || !input.writable) throw new Error('YubiKey 操作已结束')
            current = undefined
            clearInterval(probe)
            send(fields, true)
          })
        })
      }
      send(request, !onPin)
    })
  } finally {
    clearInterval(probe)
    hardwareBusy = false
  }
}
