import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { rdpLocalOnly, modeError, modeBusy, modeChanged, type FidoDevice, type FidoRequest, type FidoSnapshot, type PublicKeyPreview } from '../shared/fido'
import { elevationPayload, loginChannelErrors, loginPayload, pinRetryPayload, verifyLogin, verifyLoginGroup, type LoginGroup, type LoginRequest } from './rdpLogin'
import { receivedPublicKey } from './rdpPublicKeys'
import type { StoredResidentCredential } from './fidoCredentials'
import { FidoPinRequired } from './fidoAgent'

export type LoginReference=Pick<StoredResidentCredential,'id'|'application'|'publicKey'|'handle'|'deviceSerial'|'requiresPin'>
type SigningReply = {reference:LoginReference} | {matched:string} | {deviceReady:true} | {signature:string;reference?:LoginReference} | {touchSignature:string} | {pinRequired:true}
type HelperReply = FidoSnapshot | SigningReply | {remoteKeys:unknown}
type DiscoveryStage = 'waiting'|'connecting'|'pcsc'|'hid'|'reading'|'rdp-public'
type DiscoveryProgress = (stage:DiscoveryStage)=>void
export type SubmitFidoPin = (request:FidoRequest)=>void
type PinPrompt = (serials:number[],submit:SubmitFidoPin,devices?:FidoDevice[])=>void

function validatePin(request:{pin:string}) {
  if (typeof request.pin !== 'string' || !request.pin || Buffer.byteLength(request.pin)>63)
    throw new Error('请输入有效的 FIDO2 PIN')
}

// Rebuild every packet. Read and login prompts cannot submit PIN mutations.
function submission(request:FidoRequest,devices?:FidoDevice[]):FidoRequest {
  const {action,serial,step}=request
  if(action==='read'){
    if(step!==undefined)throw new Error('无效的读取操作')
    validatePin(request)
    return {action,serial,pin:request.pin}
  }
  const device=devices?.find(d=>d.serial===serial)
  const ready=devices?.find(d=>d.ready)
  if(ready && (ready.serial!==serial || (step!=='continue'&&step!=='discard')))
    throw new Error('请先切换 YubiKey')
  if(step==='setup'){
    const {newPin}=request
    if(!device||device.pinSet)throw new Error('请重新核对 FIDO2 PIN 状态')
    if(typeof newPin!=='string'||Array.from(newPin).length<device.minimum||Buffer.byteLength(newPin)>63||newPin.includes('\0'))
      throw new Error('新 PIN 不符合钥匙的长度要求')
    return {action,serial,step,newPin}
  }
  if(device?.pinSet===false||(step!==undefined&&!device?.ready))throw new Error('请重新核对 FIDO2 PIN 状态')
  if(step==='discard')return {action,serial,step}
  if (typeof request.name!=='string'||typeof request.username!=='string'||!request.username.trim()||[request.name,request.username].some(v=>Buffer.byteLength(v)>64))
    throw new Error('请输入账号，名称与账号各最多 64 字节')
  const {name,username}=request
  if(step==='continue')return {action,serial,step,name,username}
  validatePin(request)
  return {action,serial,pin:request.pin,name,username}
}

export type FidoMode = 'local' | 'client' | 'card'

// Only the client knows whether an empty reader list means sharing is off
// or an enabled reader failed. Never infer this from USB discovery.
export async function fidoMode(root:string,runtime:string,signal:AbortSignal):Promise<FidoMode> {
  if(process.platform==='win32' && hardwareBusy)throw new Error('另一项 YubiKey 操作正在进行，请在完成后重试')
  return queryMode(root,runtime,signal)
}
async function queryMode(root:string,runtime:string,signal:AbortSignal):Promise<FidoMode> {
  signal.throwIfAborted()
  if(process.platform!=='win32')return 'local'
  if(!app.isPackaged){
    if(/^RDP-/i.test(process.env.SESSIONNAME??''))throw new Error('请使用远程 Windows 中已安装的 TermDesk')
    return 'local'
  }
  const {executable}=resolveHelper(root,runtime)
  return new Promise((resolve,reject)=>{
    execFile(executable,['--fido-mode'],{signal,timeout:6000,windowsHide:true,maxBuffer:1024,encoding:'utf8'},(err,mode)=>{
      if(signal.aborted)return reject(new Error('已取消 YubiKey 操作'))
      if(!err && (mode==='local'||mode==='client'||mode==='card'))return resolve(mode)
      reject(new Error(!err&&mode==='busy'?modeBusy:modeError))
    })
  })
}

export function manageFido(action:FidoRequest['action'], root:string, runtime:string, signal:AbortSignal, onTouch:()=>void, onProgress:DiscoveryProgress, onPin:PinPrompt, mode:FidoMode='local'):Promise<FidoSnapshot|{remoteKeys:PublicKeyPreview[];used?:never}> {
  if(action!=='read'&&action!=='create')throw new Error('无效的 YubiKey 操作')
  if(mode==='client'&&action!=='read')throw new Error(rdpLocalOnly)
  return runHelper({action},root,runtime,signal,onTouch,onProgress,mode==='client'?undefined:(serials,submit,devices)=>{
    onPin(serials,request=>{
      if(request?.action!==action)throw new Error('YubiKey 操作已改变')
      if(!serials.includes(request.serial))throw new Error('所选 YubiKey 已不可用，请重新选择')
      submit(submission(request,devices))
    },devices)
  },mode==='card'?'--rdp-card':undefined).then(result=>{
    if (result && 'remoteKeys' in result) {
      const keys = result.remoteKeys
      if (mode==='card'||process.platform !== 'win32' || action !== 'read' || !Array.isArray(keys) || !keys.length || keys.length > 128) throw new Error('远程桌面公钥列表无效')
      return {remoteKeys:keys.map(receivedPublicKey)}
    }
    if (mode==='client')throw new Error(modeChanged)
    if (!result || !('entries' in result) || !Array.isArray(result.entries)) throw new Error('无法读取 YubiKey 返回的数据')
    return result
  })
}

function checkedLoginSignature(result:HelperReply, uv:boolean) {
  if (!result || !('signature' in result) || typeof result.signature!=='string') throw new Error('YubiKey 签名无效')
  const sig=Buffer.from(result.signature,'base64')
  const flags=uv?5:1
  if(sig.length<6 || sig.length>90 || sig.toString('base64')!==result.signature ||
    (sig[sig.length-5]&flags)!==flags)throw new Error('YubiKey 未完成本次登录要求的验证')
  return sig
}

export async function approveMacLogin(publicKey:string,challenge:string,root:string,runtime:string,signal:AbortSignal,touch:()=>void,prompt:PinPrompt,
  group?:{candidates:{publicKey:string;challenge:string}[];matched:(index:number)=>Promise<void>},
  touchFirst?:{references:LoginReference[];remember:(ref:LoginReference)=>void}) {
  if(process.platform!=='darwin')throw new Error('请在支持授权的远程桌面客户端完成操作')
  const references=touchFirst?.references.map(({id,application,publicKey,handle,deviceSerial,requiresPin})=>({id,application,publicKey,handle,deviceSerial,requiresPin}))
  const request=group?{action:'login',candidates:group.candidates,references}:{action:'login',publicKey,challenge,references}
  let requireUV=!touchFirst
  let selected=group?undefined:publicKey
  const result=await runHelper(request,root,runtime,signal,touch,undefined,(serials,submit)=>{
    requireUV=true
    prompt(serials,fields=>{
      if(fields.action!=='read'||!serials.includes(fields.serial))throw new Error('所选钥匙不可用')
      validatePin(fields)
      submit({action:'read',serial:fields.serial,pin:fields.pin})
    })
  },undefined,group?async index=>{
    await group.matched(index)
    selected=group.candidates[index].publicKey
  }:undefined)
  signal.throwIfAborted()
  if(!selected)throw new Error('客户端未匹配登录钥匙')
  const canTouch=references?.some(ref=>ref.publicKey===selected && ref.handle && !ref.requiresPin)
  const signature=checkedLoginSignature(result,requireUV||!canTouch)
  if(touchFirst && requireUV && 'signature' in result && result.reference?.publicKey===selected && result.reference.handle){
    touchFirst.remember(result.reference)
  }
  return signature
}

export async function windowsElevation(request:LoginRequest,data:Buffer,root:string,runtime:string,signal:AbortSignal,proofs?:import('./rdpLogin').ElevationProofs) {
  if(process.platform!=='win32'||!app.isPackaged)throw new Error('请使用远程 Windows 中已安装的 TermDesk')
  const payload=elevationPayload(request,data,proofs)
  const result=await runHelper({payload},root,runtime,signal,()=>{},undefined,undefined,'--rdp-login')
  signal.throwIfAborted()
  return checkedLoginSignature(result,true)
}

export async function windowsLogin(request:LoginRequest,data:Buffer,route:'mac'|'smartcard',root:string,runtime:string,signal:AbortSignal,pinRetry=false) {
  if(process.platform!=='win32'||!app.isPackaged)throw new Error('请使用远程 Windows 中已安装的 TermDesk')
  const verified=verifyLogin(request,{})
  if(request.route!==route||!verified.data.equals(data))throw new Error('SSH 登录请求与当前会话不匹配')
  if(route!=='mac')throw new Error(modeChanged)
  const input={payload:pinRetry?pinRetryPayload(request.session):loginPayload(request)}
  const result=await runHelper(input,root,runtime,signal,()=>{},undefined,undefined,'--rdp-login')
  signal.throwIfAborted()
  if(pinRetry)return checkedLoginSignature(result,true)
  return finishWindowsLogin(result)
}

// Hold the same foreground RDP request open between key discovery and PK_OK.
// The client only signs after ssh2 requests the exact verified SSH login bytes.
export async function windowsSelectLogin(group:LoginGroup,root:string,runtime:string,signal:AbortSignal) {
  if(process.platform!=='win32'||!app.isPackaged)throw new Error('请使用远程 Windows 中已安装的 TermDesk')
  const candidates=verifyLoginGroup(group,{})
  if(candidates.some(({request})=>request.route!=='mac'))throw new Error(modeChanged)
  const payload=loginPayload(group)
  if(payload.length>16384)throw new Error('登录钥匙过多，请减少备用钥匙数量')
  let resolveIndex!:(index:number)=>void, rejectIndex!:(error:unknown)=>void, proceed!:()=>void
  const selected=new Promise<number>((resolve,reject)=>{resolveIndex=resolve;rejectIndex=reject})
  const ready=new Promise<void>(resolve=>{proceed=resolve})
  const matched=async(index:number)=>{
    if(!candidates[index])throw new Error('远程登录钥匙无效')
    resolveIndex(index)
    await ready
  }
  const reply=runHelper({payload},root,runtime,signal,()=>{},undefined,undefined,'--rdp-login',matched)
  void reply.then(()=>rejectIndex(new Error('客户端未匹配登录钥匙')),rejectIndex)
  const index=await selected
  const verified=candidates[index]
  let used=false
  return {index,sign:async(data:Buffer)=>{
    signal.throwIfAborted()
    if(used||!verified.data.equals(data))throw new Error('SSH 登录请求与当前会话不匹配')
    used=true
    proceed()
    const result=await reply
    signal.throwIfAborted()
    return finishWindowsLogin(result)
  }}
}

function finishWindowsLogin(result:HelperReply){
  if(result && 'touchSignature' in result)return checkedLoginSignature({signature:result.touchSignature},false)
  return checkedLoginSignature(result,true)
}

export async function signFido(entry:StoredResidentCredential, pin:string|undefined, challenge:string, root:string, runtime:string, signal:AbortSignal, onTouch:()=>void,card=false) {
  const result=await runHelper({action:'sign',id:entry.id,handle:entry.handle,application:entry.application,publicKey:entry.publicKey,pin,challenge},root,runtime,signal,onTouch,undefined,undefined,card?'--rdp-card':undefined)
  if (result && 'pinRequired' in result && result.pinRequired) throw new FidoPinRequired()
  if (!result || !('signature' in result) || typeof result.signature!=='string') throw new Error('YubiKey 签名无效')
  const signature=Buffer.from(result.signature,'base64')
  if (signature.length<6 || signature.length>90) throw new Error('YubiKey 签名长度无效')
  return signature
}

export async function signCard(entry:StoredResidentCredential,challenge:string,root:string,runtime:string,
  signal:AbortSignal,requestPin:()=>Promise<string>,touch:()=>void,forcePin:boolean,remember:(entry:LoginReference)=>void) {
  const {id,handle,publicKey,application,requiresPin}=entry
  const digest=entry.remote?entry.credentialIdHash:id
  let prompted=false
  const result=await runHelper({action:'card-sign',entry:{id,handle,publicKey,application,requiresPin,digest},challenge,forcePin},
    root,runtime,signal,touch,undefined,undefined,'--rdp-card',undefined,()=>{
      prompted=true
      return requestPin()
    })
  signal.throwIfAborted()
  const signature=checkedLoginSignature(result,prompted||forcePin||!!requiresPin||!handle)
  if(!handle && 'signature' in result && result.reference){
    const ref=result.reference
    if(!prompted || ref.application!==application || ref.publicKey!==publicKey || !ref.handle || ref.handle.length>1368 ||
       (digest && digest!==ref.id) || createHash('sha256').update(Buffer.from(ref.handle,'base64')).digest('hex')!==ref.id)
      throw new Error('共享读卡器返回的凭据无效')
    remember({id:ref.id,handle:ref.handle,publicKey,application,requiresPin:ref.requiresPin})
  }
  return signature
}

export async function matchFido(entries:StoredResidentCredential[],pin:string|undefined,root:string,runtime:string,signal:AbortSignal,card=false):Promise<StoredResidentCredential> {
  if(card && entries.some(entry=>!entry.handle)){
    const candidates=entries.map(({application,publicKey,remote,id,credentialIdHash})=>({
      application,publicKey,digest:remote?credentialIdHash:id
    }))
    const result=await runHelper({action:'resolve',candidates,pin},root,runtime,signal,()=>{},undefined,undefined,'--rdp-card')
    if('pinRequired' in result)throw new FidoPinRequired()
    const ref='reference' in result && result.reference
    if(!ref || !ref.handle || !ref.publicKey || ref.handle.length>1368 ||
       createHash('sha256').update(Buffer.from(ref.handle,'base64')).digest('hex')!==ref.id)
      throw new Error('共享读卡器返回的凭据无效')
    const index=candidates.findIndex(key=>key.application===ref.application && key.publicKey===ref.publicKey &&
      (!key.digest||key.digest===ref.id))
    if(index<0)throw new Error('当前 YubiKey 未匹配这台主机的登录钥匙')
    return {...entries[index],id:ref.id,handle:ref.handle,requiresPin:ref.requiresPin}
  }
  const candidates=entries.map(({id,handle,application,requiresPin,deviceSerial})=>({id,handle,application,requiresPin,deviceSerial}))
  const result=await runHelper({action:'match',candidates,pin},root,runtime,signal,()=>{},undefined,undefined,card?'--rdp-card':undefined)
  if ('pinRequired' in result)throw new FidoPinRequired()
  const entry='matched' in result && entries.find(item=>item.id===result.matched)
  if(!entry)throw new Error('当前 YubiKey 未匹配这台主机的登录钥匙')
  return entry
}

export async function waitForFido(root:string,runtime:string,signal:AbortSignal,card=false) {
  const result=await runHelper({action:'detect'},root,runtime,signal,()=>{},undefined,undefined,card?'--rdp-card':undefined)
  if (!result || !('deviceReady' in result) || !result.deviceReady) throw new Error('未检测到 YubiKey')
}

// Console operations use the Windows service client. Shared PC/SC access
// runs without elevation inside its RDP session, never in the service.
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

function parseDeviceList(line: string): {serials:number[];devices?:FidoDevice[]} | undefined {
  try {
    const packet=JSON.parse(line)
    const devices:FidoDevice[]|undefined=packet.devices
    if(devices!==undefined&&(!Array.isArray(devices)||devices.some(d=>!d||typeof d.pinSet!=='boolean'||
       !Number.isInteger(d.minimum)||d.minimum<4||d.minimum>63||
       (d.ready!==undefined&&(d.ready!==true||!d.pinSet)))||
       devices.filter(d=>d.ready).length>1))return
    const serials=devices?devices.map(d=>d.serial):packet.serials
    if (Array.isArray(serials) && serials.length > 0 &&
        serials.every(n => Number.isSafeInteger(n) && n > 0) &&
        new Set(serials).size === serials.length) return {serials,devices}
  } catch {
    // Invalid device lists terminate this request without exposing helper output.
  }
}

let hardwareBusy = false
async function runHelper(request: object, root: string, runtime: string, signal: AbortSignal,
  onTouch: () => void, onProgress?: DiscoveryProgress, onPin?: PinPrompt, channel?:'--rdp-login'|'--rdp-card', onMatch?:(index:number)=>Promise<void>,
  cardPin?:()=>Promise<string>): Promise<HelperReply> {
  const card=channel==='--rdp-card'
  // Management was just routed by the caller. A login or sudo operation
  // can reach this point much later, e.g. after waiting for a PIN.
  if(card && !onPin && await fidoMode(root,runtime,signal)!=='card')throw new Error(modeChanged)
  if (hardwareBusy) throw new Error('另一项 YubiKey 操作正在进行，请在完成后重试')
  const { executable, args, service } = card ?
    {executable:join(runtime,'Scripts','python.exe'),args:['-I','-B',join(root,'credentials.py'),'--rdp-card'],service:false} :
    resolveHelper(root, runtime)
  signal.throwIfAborted()
  hardwareBusy = true
  let probe: ReturnType<typeof setInterval> | undefined
  let stopRelay:(()=>void)|undefined
  let forcedExit:ReturnType<typeof setTimeout>|undefined
  const relay=channel==='--rdp-login'?new AbortController():undefined
  try {
    return await new Promise<HelperReply>((resolve, reject) => {
      const child = execFile(executable, channel && !card?[channel]:args, {
        signal:relay?.signal??signal, timeout: relay?96000:(onPin||onProgress) ? 180000 : 90000, killSignal: 'SIGKILL',
        maxBuffer: 512 * 1024, encoding: 'utf8', windowsHide: true,
      }, (error, stdout, stderr) => {
        if (signal.aborted) return reject(new Error('已取消 YubiKey 操作'))
        if (error) {
          if(channel && !card) return reject(new Error('远程登录组件不可用，请更新两端 TermDesk 并重连 RDP'))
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
          if(relay && reply.error)throw new Error(loginChannelErrors.get(reply.error) ?? loginChannelErrors.get('rdp-login-unavailable'))
          if (service && reply.error === 'rdp-local-only') throw new Error(rdpLocalOnly)
          if (service && reply.error === 'rdp-public-unavailable') throw new Error('当前远程桌面没有公钥通道。请确认客户端支持公钥转发，更新两端的 TermDesk 并重新连接。')
          if (service && reply.error === 'rdp-public-cancelled') throw new Error('客户端已取消或未完成本次公钥读取。')
          if (service && reply.error === 'rdp-public-expired') throw new Error('未收到有效的 SSH 公钥，请重新点击「读取钥匙」并在客户端确认发送。')
          if (reply.error) throw new Error(String(reply.error))
          resolve(reply.result)
        } catch (e) { reject(e) }
      })

      let waitingForPin=false, cardPinRequested=false
      createInterface({input: child.stderr!}).on('line', line => {
        if (signal.aborted) return
        // A late progress event on stderr must not hide a PIN form from stdout.
        if (line==='card-pin' && card && cardPin && !cardPinRequested) {
          waitingForPin=cardPinRequested=true
          void cardPin().then(async pin=>{
            if(await queryMode(root,runtime,signal)!=='card')throw new Error(modeChanged)
            signal.throwIfAborted()
            waitingForPin=false
            send({pin},true)
          }).catch(error=>{child.kill('SIGKILL');reject(error)})
        } else if (line === 'touch' && !waitingForPin) onTouch()
        else if (service && line === 'rdp-public') onProgress?.(line)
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

      if(onMatch){
        let seen=false
        createInterface({input:child.stdout!}).on('line',line=>{
          if(!line.startsWith('{"matchedIndex":')||signal.aborted)return
          const match=/^\{"matchedIndex":\s*(\d{1,3})\}$/.exec(line)
          if(seen||!match){child.kill('SIGKILL');return}
          seen=true
          void onMatch(Number(match[1])).then(()=>{
            // A touch-first device can request its PIN after SSH accepts the key.
            if(!signal.aborted && input.writable)send({ready:true},!onPin)
          }).catch(()=>child.kill('SIGKILL'))
        })
      }
      if (onPin) {
        // stdout is private to this invocation. Never log the serial or the PIN.
        let current: number[] | undefined
        createInterface({input: child.stdout!}).on('line', line => {
          if (signal.aborted || !input.writable || !(line.startsWith('{"serials":')||line.startsWith('{"devices":'))) return
          const list = parseDeviceList(line)
          if (!list) { child.kill('SIGKILL'); return }
          const {serials,devices}=list
          current = serials
          waitingForPin=true
          probe ??= setInterval(() => {
            if (!signal.aborted && input.writable) send({check: true}, false)
          }, 1500)
          onPin(serials, fields => {
            if (current !== serials || signal.aborted || !input.writable) throw new Error('YubiKey 操作已结束')
            current = undefined
            waitingForPin=false
            clearInterval(probe)
            probe=undefined
            const intermediate=fields.action==='create'&&(fields.step==='setup'||fields.step==='discard')
            send(fields, !onMatch&&!intermediate)
          },devices)
        })
      }
      send(request, !onPin && !onMatch && !cardPin)
      if(relay){
        // Give the current-session bridge time to withdraw its Mac prompt on EOF.
        stopRelay=()=>{
          input.end()
          forcedExit=setTimeout(()=>relay.abort(),1200)
          forcedExit.unref()
        }
        signal.addEventListener('abort',stopRelay,{once:true})
        if(signal.aborted)stopRelay()
      }
    })
  } finally {
    clearInterval(probe)
    if(stopRelay)signal.removeEventListener('abort',stopRelay)
    clearTimeout(forcedExit)
    hardwareBusy = false
  }
}
