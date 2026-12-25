import { appendFileSync, mkdirSync, renameSync, statSync } from 'node:fs'
import { constants } from 'node:os'
import { join } from 'node:path'

// These calls can run for every keystroke, frame or resize. Retain their failures.
const frequent = new Set(['team:write','team:resize','team:performance','ssh:write','ssh:resize','serial:write','rdp:input','rdp:bounds','rdp:present','rdp:obstruct','window:geometry','files:transfers'])
const reasons: [RegExp,string][] = [
  [/超时|timed? ?out/i,'timeout'], [/取消|cancel/i,'cancelled'],
  [/连接被拒绝|ECONNREFUSED/i,'connection-refused'], [/无法解析主机地址|ENOTFOUND/i,'dns'],
  [/未接受.*公钥|认证失败|验证失败|密码错误|authentication failed/i,'authentication'],
  [/已锁定|请.*解锁/,'locked'], [/权限|permission denied|root 提示符/i,'permission'],
  [/断开|连接已关闭|disconnected/i,'disconnected'], [/退出码|未正常结束/,'command-failed']
]

export function failureDetails(error:unknown) {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const code = error instanceof Error && 'code' in error && typeof error.code === 'string' && Object.hasOwn(constants.errno,error.code) ? error.code : undefined
  // Only emit a fixed classification and compiled source coordinates. Driver and
  // remote errors can contain commands, credentials or file contents verbatim.
  const reason = reasons.find(([pattern])=>pattern.test(message))?.[1]
  const frames = error instanceof Error ? (error.stack ?? '').slice(message.length)
    .split('\n').filter(line=>/^\s+at /.test(line))
    .map(line=>line.match(/[/\\]out[/\\](main|preload)[/\\](index\.[cm]?js:\d+:\d+)\)?$/))
    .filter(match=>match!==null).slice(0,3).map(match=>match[1]+'/'+match[2]) : []
  return {reason,code,frames:frames.length ? frames : undefined}
}

export function createDebugLog(directory:string) {
  const file=join(directory,'termdesk-debug.log')
  const limit=2*1024*1024
  let sequence=0, bytes=0, fileAvailable=true
  try {
    mkdirSync(directory,{recursive:true,mode:0o700})
    bytes=statSync(file,{throwIfNoEntry:false})?.size ?? 0
  } catch {fileAvailable=false;console.warn('[TermDesk] 调试日志目录不可用')}
  function write(event:string, fields:Record<string,unknown>={}) {
    const line=JSON.stringify({time:new Date().toISOString(),pid:process.pid,event,...fields})
    console.info('[TermDesk]',line)
    if (!fileAvailable) return
    try {
      const size=Buffer.byteLength(line)+1
      if (bytes && bytes+size>limit) {renameSync(file,file+'.1');bytes=0}
      appendFileSync(file,line+'\n',{mode:0o600})
      bytes+=size
    } catch {fileAvailable=false;console.warn('[TermDesk] 写入调试日志失败，后续日志输出到终端')}
  }
  async function ipc<T>(channel:string,windowId:number,run:()=>Promise<T>,operation?:string) {
    const request=++sequence, start=performance.now()
    const fields={channel,operation,request,windowId}
    if (!frequent.has(channel)) write('ipc.start',fields)
    try {
      const result=await run()
      if (!frequent.has(channel)) write('ipc.done',{...fields,ms:Math.round(performance.now()-start)})
      return result
    } catch (error) {
      write('ipc.error',{...fields,ms:Math.round(performance.now()-start),...failureDetails(error)})
      throw error
    }
  }
  return {write,ipc}
}
