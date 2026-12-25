import type { DatabaseAction, DockerDatabase } from './dockerDatabase'
import type { TuningOverview, LimitDetails, TuningChange } from './linuxTuning'
import type { SoftwareInventory, SoftwareRemoval, SoftwareCatalog, SoftwareSelection } from './software'
export type RuleDirection = 'in' | 'out'
export interface FirewallRule {
  direction?: RuleDirection
  action: 'allow' | 'deny'
  protocol: 'tcp' | 'udp' | 'all'
  port: number | null
  zone?: string
  iface?: string
  blocklist?: true
  source: string
  note: string
}
export type ListType = 'allowlist' | 'blocklist'
export interface FirewallTemplate { type?: ListType; id: string; name: string; rules: FirewallRule[] }

export function parseRule(value: unknown): FirewallRule {
  return parseFirewallRule(value, false)
}

function parseFirewallRule(value: unknown, normalizeList24: boolean): FirewallRule {
  const rule = value as FirewallRule
  if (!rule || (rule.direction !== undefined && !['in','out'].includes(rule.direction)) || !['allow','deny'].includes(rule.action) || !['tcp','udp','all'].includes(rule.protocol)
    || (rule.port !== null && (!Number.isInteger(rule.port) || rule.port < 1 || rule.port > 65535))
    || typeof rule.source !== 'string' || typeof rule.note !== 'string' || rule.note.length > 80
    || /[\x00-\x1f\x7f]/.test(rule.note)) throw new Error('请检查规则的协议、端口和备注')
  if (rule.blocklist!==undefined && (rule.blocklist!==true || rule.direction==='out' || rule.action!=='deny')) throw new Error('黑名单只支持拒绝入站')
  if ((rule.zone !== undefined && (typeof rule.zone !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(rule.zone) || rule.direction==='out'))
    || (rule.iface !== undefined && (typeof rule.iface !== 'string' || !/^[a-zA-Z0-9_.:-]{1,15}$/.test(rule.iface)))
    || (rule.zone && rule.iface)) throw new Error('防火墙作用范围无效')
  const match = /^(\d{1,3}(?:\.\d{1,3}){3})(?:\/(\d{1,2}))?$/.exec(rule.source)
  if (!match || match[1].split('.').some(v=>String(Number(v))!==v || Number(v)>255)
    || (match[2] !== undefined && (String(Number(match[2]))!==match[2] || Number(match[2])>32))) throw new Error((rule.direction==='out'?'目标':'来源')+'须为 IPv4 地址或 CIDR 网段')
  const prefix = Number(match[2] ?? 32)
  const address = match[1].split('.').reduce((n,part)=>n*256+Number(part),0)
  let source = rule.source
  if (address % 2**(32-prefix)) {
    if (!normalizeList24 || prefix !== 24) throw new Error('CIDR 请填写网段起始地址')
    source = match[1].slice(0, match[1].lastIndexOf('.') + 1) + '0/24'
  }
  return {...(rule.blocklist ? {blocklist:true as const} : {}), ...(rule.zone ? {zone:rule.zone} : {}), ...(rule.iface ? {iface:rule.iface} : {}), direction:rule.direction ?? 'in',action:rule.action,protocol:rule.protocol,port:rule.port,source,note:rule.note.trim()}
}
export function parseTemplates(value: unknown): FirewallTemplate[] {
  if (!Array.isArray(value) || value.length>200) throw new Error('防火墙模板列表无效')
  const ids = new Set<string>(), names = new Set<string>()
  return value.map(item=>{
    if (!item || typeof item.id!=='string' || !/^[a-zA-Z0-9-]{1,64}$/.test(item.id) || ids.has(item.id)
      || typeof item.name!=='string' || !item.name.trim() || item.name.length>80 || names.has(item.name.trim())
      || !Array.isArray(item.rules) || !item.rules.length || item.rules.length>64) throw new Error('模板须有唯一名称，并包含 1–64 条规则')
    ids.add(item.id); names.add(item.name.trim())
    const rules: FirewallRule[] = item.rules.map(parseRule)
    if (item.type !== undefined && item.type !== 'allowlist' && item.type !== 'blocklist') throw new Error('未知模板类型')
    if (rules.some(r=>r.iface || r.zone || r.blocklist)) throw new Error('请在使用模板时选择生效范围')
    if (item.type && rules.some(r=>r.direction!=='in' || r.action!==(item.type==='allowlist'?'allow':'deny')
      || r.port!==rules[0].port || r.protocol!==rules[0].protocol)) throw new Error('名单规则的方向、动作和端口设置必须一致')
    return {id:item.id,name:item.name.trim(),...(item.type ? {type:item.type} : {}),rules}
  })
}
export const templateTypeLabel = (type?: ListType) => type==='allowlist'?'白名单':type==='blocklist'?'黑名单':'自定义规则'

export function listPort(value: string) {
  if (!value) return null
  if (!/^\d{1,5}$/.test(value) || Number(value)<1 || Number(value)>65535) throw new Error('端口须为 1–65535 的整数，或留空表示全部')
  return Number(value)
}

export function listRules(text: string, type: ListType, port: number | null, protocol: FirewallRule['protocol']): FirewallRule[] {
  const rules = new Map<string, FirewallRule>()
  for (const [index, line] of text.split('\n').entries()) {
    const source = line.trim()
    if (!source) continue
    try {
      const rule = parseFirewallRule({direction:'in',action:type==='allowlist'?'allow':'deny',port,protocol,source,note:''}, true)
      rules.set(rule.source.replace(/\/32$/, ''), rule)
    } catch (error) { throw new Error('第 '+(index+1)+' 行：'+(error as Error).message) }
  }
  if (!rules.size || rules.size>64) throw new Error('请填写 1–64 个不同的 IPv4 地址或 CIDR')
  return [...rules.values()]
}

export function blocksCurrentSsh(rule:FirewallRule, port:number, peer:string) {
  if (rule.direction==='out' || rule.action!=='deny') return false
  if (rule.port!==null) {
    if (rule.protocol==='udp' || rule.port!==port) return false
    if (!rule.blocklist) return true
  }
  const [network, prefix='32'] = rule.source.split('/')
  const ipv4 = peer.replace(/^::ffff:/i,'')
  if (!/^\d+(?:\.\d+){3}$/.test(ipv4)) return false
  const number = (address:string)=>address.split('.').reduce((n,v)=>n*256+Number(v),0)
  return Math.floor(number(ipv4)/2**(32-Number(prefix)))===Math.floor(number(network)/2**(32-Number(prefix)))
}

export interface NetworkSample { time:number; defaultName:string; interfaces:{name:string;index:number;tx:string;rx:string}[] }
export type FirewallManager = 'ufw' | 'firewalld'
export const zoneTargets = ['default', 'ACCEPT', 'REJECT', 'DROP'] as const
export type ZoneTarget = typeof zoneTargets[number]
export function isZoneTarget(value: unknown): value is ZoneTarget {
  return zoneTargets.some(target => target === value)
}
export type ManagedService = 'docker' | 'supervisor'
export type ProcessAction = 'start' | 'stop' | 'restart'
export type ServiceAction = ProcessAction | 'reload'
export type NginxAction = 'start' | 'stop' | 'restart' | 'reload'
export interface NginxSite {
  names:string[]; listen:string[]; roots:string[]; proxies:string[]; file:string; default:boolean; ssl:boolean; redirect:boolean
}
export interface SupervisorFileTarget {process:string;path:string}
export interface OpsResponse {
  terminalStatus:{restricted:boolean;root?:boolean}
  serviceOverview:{state:'running'|'stopped'|'unknown';manager:string}
  serviceAction:boolean
  readSupervisorConfig:{text:string;revision:string}
  updateSupervisorConfig:{written:true;path:string}
  writeSupervisorConfig:{written:true;path:string}|{written:false;path:string;revision:string}
  nginxOverview:{state:'running'|'stopped'|'unknown';statusError:string;error:string;config:{path:string;text:string;workers:string;sites:NginxSite[];directory:string}|null}
  nginxSiteRead:{text:string;revision:string}
  nginxSiteWrite:{path:string}
  nginxAction:boolean
  tuning:TuningOverview
  tuningLimits:LimitDetails
  applyTuning:string
  softwareInventory:SoftwareInventory & {terminalRoot:boolean}
  dockerDatabase:{completed:boolean}
  softwareRemove:{command:string}
  softwareVersions:SoftwareCatalog
  softwareInstall:{installed:boolean}
  services:{status:'missing'|'inactive'|'ready';rows:{name:string;state:string}[]}
  supervisorProcessAction:boolean
  supervisorLog:string|{following:true}
  stopManagedLog:boolean
  supervisorServices:{name:string;state:string;config:string}[]
  unitConfig:string[]
  journal:string[]
  databaseMetrics:Record<string,number>
  dockerContainerAction:boolean
  containers:{id:string;name:string;project:string;image:string;state:string;status:string}[]
  logs:{lines:string[];restarts:number;exit:number;running:boolean;following?:boolean}
  mounts:{path:string;used:number;total:number;inodes:number}[]
  directories:{path:string;size:number;kind:'file'|'directory'}[]
  performance:{
    cpu:{total:number;idle:number;cores:number}
    memory:{total:number;used:number}
    network:NetworkSample
    disks:OpsResponse['mounts']
  }
  network:NetworkSample
  firewall:{manager:FirewallManager;zone?:string;zoneStatus?:string;interfaces?:string[];policies?:string;policyError?:string;status:string;active:boolean|null;port:number;peer:string;permissionDenied?:boolean}
  setZoneTarget:{target:ZoneTarget}
  apply:{done:number;error:string}
}
export interface OpsInput {
  terminalStatus?:never
  serviceOverview:{product:ManagedService}
  serviceAction:{product:ManagedService;action:ServiceAction}
  readSupervisorConfig:SupervisorFileTarget
  updateSupervisorConfig:SupervisorFileTarget & {text:string;revision:string}
  writeSupervisorConfig:{text:string;filename?:string;revision?:string}
  nginxOverview?:never
  nginxSiteRead:{path:string}
  nginxSiteWrite:{path:string;text:string;revision?:string}
  nginxAction:{action:NginxAction}
  tuning?:never
  tuningLimits:{unit:string}
  applyTuning:TuningChange
  softwareInventory?:never
  dockerDatabase:DatabaseAction
  softwareRemove:SoftwareRemoval
  softwareVersions:{product:SoftwareSelection['product']}
  softwareInstall:SoftwareSelection
  setZoneTarget:{zone:string;previous:ZoneTarget;target:ZoneTarget;confirmReload:true}
  supervisorProcessAction:{process:string;action:ProcessAction}
  supervisorLog:{process:string;stream:'stdout'|'stderr';token?:string}
  stopManagedLog:{token:string}
  supervisorServices?:never; unitConfig:{unit:string}
  databaseMetrics:{id:string;product:DockerDatabase}
  dockerContainerAction:{id:string;action:ProcessAction}
  services?:never; journal:{unit:string;minutes:number}; containers?:never; logs:{id:string;lines:number;token?:string}
  performance?:never; mounts?:never; directories:{path:string}; network?:never; firewall?:never; apply:{rules:FirewallRule[];manager:FirewallManager;zone?:string;allowPolicyReload?:boolean;enable?:boolean}
}
export type OpsKind = keyof OpsResponse
export const newRule = (direction:RuleDirection='in'):FirewallRule=>({direction,action:'allow',protocol:'tcp',port:443,source:'0.0.0.0/0',note:''})
export function ruleLabel(r:FirewallRule) {
  return [r.direction ?? 'in',r.action,r.source,r.port ?? '*',r.port===null?'any':r.protocol,r.zone ?? '',r.iface ?? '',r.blocklist?'first':''].join('|')
}
