import type { Client, ClientChannel } from 'ssh2'
import program from './linux-operations.py?raw'
import nginxProgram from './linux-nginx.py?raw'
import tuningProgram from './linux-tuning.py?raw'
import softwareProgram from './linux-software.py?raw'
import officialSources from './official-software.py?raw'
import { managedPackages, softwareProduct } from './softwareInstall'
import { isZoneTarget, parseRule, type OpsResponse, type OpsInput, type OpsKind } from '../shared/operations'

const pythonCommand = (program:string) => "exec python3 -I -c '" + program.replaceAll("'", "'\\''") + "'"
export const operationCommand = pythonCommand(program)
const nginxCommand = pythonCommand(nginxProgram)
const tuningCommand = pythonCommand(tuningProgram+'\n'+program)
const softwareCommand = pythonCommand(officialSources+'\n'+softwareProgram)
const supported = new Set(['serviceOverview','serviceAction','nginxOverview','nginxAction','tuning','tuningLimits','applyTuning','softwareInventory','softwareVersions','network','mounts','directories','services','supervisorServices','unitConfig','journal','containers','logs','firewall','apply','setZoneTarget'])
export function isOpsKind(value:unknown):value is OpsKind {
  return typeof value==='string' && (supported.has(value) || value==='softwareInstall' || value==='softwareRemove' || value==='dockerDatabase')
}
export function requestBody(kind: OpsKind, input: unknown) {
  if (!supported.has(kind)) throw new Error('未知运维工具')
  if (kind === 'serviceOverview' || kind === 'serviceAction') {
    const {product,action}=(input??{}) as Partial<OpsInput['serviceAction']>
    if(product!=='docker' && product!=='supervisor')throw new Error('未知系统服务')
    if(kind==='serviceAction' && action!=='start' && action!=='stop' && action!=='restart')throw new Error('未知服务操作')
    return JSON.stringify({kind,input:kind==='serviceOverview'?{product}:{product,action}})
  }
  if (kind === 'nginxOverview') return JSON.stringify({kind,input:{}})
  if (kind === 'nginxAction') {
    const action = (input as Partial<OpsInput['nginxAction']> | null)?.action
    if (!action || !['start','stop','restart','reload'].includes(action)) throw new Error('未知 Nginx 操作')
    return JSON.stringify({kind,input:{action}})
  }
  if (kind === 'softwareInventory') return JSON.stringify({kind,input:{patterns:managedPackages}})
  if (kind === 'softwareVersions') return JSON.stringify({kind,input:{product:softwareProduct(input)}})
  if (kind === 'setZoneTarget') {
    const {zone, previous, target, confirmReload} = (input ?? {}) as Partial<OpsInput['setZoneTarget']>
    if (typeof zone !== 'string' || !/^[a-zA-Z0-9_-]+$/.test(zone) || !isZoneTarget(previous) || !isZoneTarget(target) || confirmReload !== true)
      throw new Error('请重新确认区域、策略和重载操作')
    return JSON.stringify({kind, input:{zone, previous, target, confirmReload}})
  }
  if (kind==='apply') {
    const {rules,manager='ufw',zone,allowPolicyReload}=(input ?? {}) as {rules?:unknown;manager?:unknown;zone?:unknown;allowPolicyReload?:unknown}
    if (manager!=='ufw' && manager!=='firewalld') throw new Error('防火墙管理工具无效')
    if (manager==='firewalld' && (typeof zone!=='string' || !/^[a-zA-Z0-9_-]+$/.test(zone))) throw new Error('请刷新 firewalld 默认区域')
    if (!Array.isArray(rules) || !rules.length || rules.length>64) throw new Error('请选择 1–64 条规则')
    const {enable,token} = input as {enable?:boolean;token?:string}
    if (enable === true && (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token))) throw new Error('缺少 SSH 回连验证')
    return JSON.stringify({kind,input:{rules:rules.map(parseRule),manager,zone,allowPolicyReload:allowPolicyReload===true,
      ...(enable === true ? {enable,token} : {})}})
  }
  const body=JSON.stringify({kind,input:input??{}})
  if (body.length>8192) throw new Error('运维请求过长')
  return body
}
export function managedTerminalScript(kind:'containers'|'logs'|'supervisorServices'|'serviceAction'|'softwareInventory'|'applyTuning'|'tuningLimits'|'nginxOverview'|'nginxAction',input:unknown) {
  const command = kind === 'serviceAction' || kind==='containers' || kind==='logs' || kind==='supervisorServices' ? operationCommand : kind === 'softwareInventory' ? softwareCommand : kind === 'nginxOverview' || kind === 'nginxAction' ? nginxCommand : tuningCommand
  return command + " <<'TD_OPERATION_INPUT'\n" + requestBody(kind,input) + '\nTD_OPERATION_INPUT\n'
}
export function directoryScanScript(input:unknown) {
  const path = (input as Partial<OpsInput['directories']> | null)?.path
  if (typeof path !== 'string' || !path.startsWith('/') || path.length > 4096 || path.includes('\0')) throw new Error('目录无效')
  const body = requestBody('directories',{path})
  return operationCommand + " <<'TD_DISK_INPUT'\n" + body + '\nTD_DISK_INPUT\n'
}
export function parseOperationResult<T>(output:string):T {
  const result = JSON.parse(output)
  if (typeof result.error === 'string') throw new Error(result.error)
  if (!Object.hasOwn(result,'data')) throw new Error('无效工具结果')
  return result.data
}
// Terminal permissions are attached by SshSessions after probing the interactive shell.
type RemoteResponse = Omit<OpsResponse,'softwareInventory'|'tuning'> & {
  softwareInventory:Omit<OpsResponse['softwareInventory'],'terminalRoot'>
  tuning:Omit<OpsResponse['tuning'],'root'>
}

export function runOperation<K extends OpsKind>(client:Client,kind:K,input:unknown,signal:AbortSignal):Promise<RemoteResponse[K]> {
  const body=requestBody(kind,input)
  return new Promise((resolve,reject)=>{
    let channel:ClientChannel|undefined,finished=false,bytes=0
    const chunks:Buffer[]=[]
    const finish=(error?:Error)=>{
      if(finished)return
      finished=true
      clearTimeout(timer)
      signal.removeEventListener('abort',cancel)
      client.off('close',disconnect)
      if(error){reject(error);return}
      try{
        resolve(parseOperationResult<RemoteResponse[K]>(Buffer.concat(chunks).toString()))
      }catch(e){reject(e)}
    }
    const stop=(reason:string)=>{
      if(finished)return
      finish(new Error(reason))
      if(channel){try{channel.signal('TERM')}catch{/* connection already closed */}channel.destroy()}
    }
    const cancel=()=>stop('操作已取消')
    const disconnect=()=>finish(new Error('SSH 连接已断开，请重新检查远端状态'))
    const timer=setTimeout(()=>stop('读取超时，请检查远端状态'),kind==='softwareVersions'?480000:kind==='serviceAction'||kind==='applyTuning'||kind==='nginxAction'||kind==='directories'?120000:(kind==='apply'||kind==='setZoneTarget')?180000:45000)
    signal.addEventListener('abort',cancel,{once:true})
    client.once('close',disconnect)
    if(signal.aborted){cancel();return}
    const command = kind==='nginxOverview'||kind==='nginxAction' ? nginxCommand
      : kind==='softwareVersions'||kind==='softwareInventory' ? softwareCommand
      : ['tuning','tuningLimits','applyTuning'].includes(kind) ? tuningCommand : operationCommand
    client.exec(command,(err,stream)=>{
      if(err){finish(new Error('SSH 服务器未能打开工具通道'));return}
      channel=stream
      if(finished){stream.destroy();return}
      stream.stderr.resume()
      stream.on('error',disconnect)
      stream.on('data',(part:Buffer)=>{
        bytes+=part.length
        if(bytes>2*1024*1024)stop('返回数据超过 2 MiB，请缩小范围')
        else chunks.push(part)
      })
      stream.once('close',(code:number|null)=>finish(code===0?undefined:new Error(code===127?'远端缺少 Python 3':'远端工具未正常结束，请检查 Linux 环境和操作结果')))
      stream.end(body)
    })
  })
}
