import { execFile } from 'node:child_process'
import { app } from 'electron'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { FidoRequest, FidoSnapshot } from '../shared/fido'
import type { StoredResidentCredential } from './fidoCredentials'
import { FidoPinRequired } from './fidoAgent'

type SigningReply = {matched:string} | {deviceReady:true} | {signature:string} | {pinRequired:true}

export function manageFido(request:FidoRequest, root:string, runtime:string, signal:AbortSignal, onTouch:()=>void):Promise<FidoSnapshot> {
  if (!request || !['read','create'].includes(request.action) || typeof request.pin !== 'string' || !request.pin || Buffer.byteLength(request.pin)>63)
    throw new Error('请输入有效的 FIDO2 PIN')
  if (request.action==='create' && (typeof request.name!=='string' || typeof request.username!=='string' || !request.username.trim() || [request.name,request.username].some(v=>Buffer.byteLength(v)>64)))
    throw new Error('请输入账号，名称与账号各最多 64 字节')
  return runHelper(request,root,runtime,signal,onTouch).then(result=>{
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

let hardwareBusy=false
async function runHelper(request:object,root:string,runtime:string,signal:AbortSignal,onTouch:()=>void):Promise<FidoSnapshot|SigningReply> {
  if(hardwareBusy)throw new Error('另一项 YubiKey 操作正在进行，请在完成后重试')
  const windows=process.platform==='win32'
  const candidates=[join(runtime,windows?'Scripts/python.exe':'bin/python')]
  if (process.platform==='darwin') candidates.push('/opt/homebrew/opt/ykman/libexec/bin/python','/usr/local/opt/ykman/libexec/bin/python')
  const python=candidates.find(p=>existsSync(p))
  const bundled = windows && app.isPackaged
  if (!python) throw new Error(bundled ? '内置 FIDO2 运行组件缺失，请重新安装 TermDesk' : '缺少 FIDO2 运行组件，请按 TermDesk 凭据文档安装')
  hardwareBusy=true
  try{return await new Promise<FidoSnapshot|SigningReply>((resolve,reject)=>{
    const child=execFile(python,['-I','-B',join(root,'credentials.py')],{
      signal, timeout:90000, killSignal:'SIGKILL', maxBuffer:512*1024, encoding:'utf8', windowsHide:true,
    },(error,stdout,stderr)=>{
      if (error) {
        if (signal.aborted) reject(new Error('已取消 YubiKey 操作'))
        else if (stderr.includes('ModuleNotFoundError') || stderr.includes('ImportError')) {
          reject(new Error(bundled ? '内置 FIDO2 运行组件加载失败，请重新安装 TermDesk' : 'FIDO2 运行组件不完整，请按凭据文档安装依赖'))
        } else reject(new Error('YubiKey 操作中断，请重新读取钥匙确认状态'))
        return
      }
      try {
        const reply=JSON.parse(stdout)
        if (reply.error) throw new Error(String(reply.error))
        resolve(reply.result)
      } catch (e) { reject(e) }
    })
    const progress=createInterface({input:child.stderr!})
    progress.on('line',line=>{if(line==='touch'&&!signal.aborted)onTouch()})
    child.stdin!.on('error',()=>{})
    const input=Buffer.from(JSON.stringify(request)+'\n')
    child.stdin!.end(input,()=>input.fill(0))
  })}finally{hardwareBusy=false}
}
