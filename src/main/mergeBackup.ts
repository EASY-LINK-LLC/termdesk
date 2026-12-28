import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { createEmptyWorkspace, parseWorkspace } from '../shared/model'
import { groupRows, type HostGroup } from '../shared/hostGroups'
import { parseSnippets } from '../shared/snippets'
import { apiVariablesDocument } from './apiVariables'
import { apiDocument, readApiLibrary } from './apiLibrary'
import { readSources, sourcesDocument } from './dataSources/profiles'
import { readTeamProfiles, teamDocument, workspaceKey } from './team/profiles'
import { readVmrackRecord, vmrackAccountKey, vmrackDocument } from './vmrack'
import { credentialEndpoint } from './hostEndpoint'
import { isSshHost, type Host } from '../shared/model'
import { isFidoReference } from '../shared/vault'
import { gatewayIdentity } from './rdpGateway'
import type { MergeSummary } from '../shared/security'
import { parseRootPasswords, rootPasswordDocument, sameServer } from './hostRootPasswords'
import { fidoDocument, parseFidoCredentials, type StoredResidentCredential } from './fidoCredentials'
import { rdpKeysDocument, parseRdpKeyProfiles } from '../shared/rdpKeys'
import { parseHostSystems } from './hostSystems'
import type { FileName } from './workspaceDatabase'

interface Certificate {host:string;port:number;fingerprint:string}
const {parseStore:certificates} = createRequire(import.meta.url)('../../prototypes/rdp/certificate-trust.cjs') as {
  parseStore(value:unknown):Certificate[]
}

function appendMissing<T>(local:T[], incoming:T[], key:(row:T)=>string):T[] {
  const seen=new Set(local.map(key))
  const result=[...local]
  for(const row of incoming){
    const id=key(row)
    if(!seen.has(id)){seen.add(id);result.push(row)}
  }
  return result
}

function availableName(name:string, used:Set<string>, limit:number){
  let candidate=name
  for(let n=2;name && used.has(candidate);n++){
    const suffix=' ('+n+')'
    candidate=name.slice(0,limit-suffix.length)+suffix
  }
  used.add(candidate)
  return candidate
}

function workspace(local:string|undefined, incoming:string){
  const current=local?parseWorkspace(JSON.parse(local)):createEmptyWorkspace()
  const backup=parseWorkspace(JSON.parse(incoming))
  const rows:HostGroup[]=groupRows(current.groups)
  const groups=[...current.groups]
  const aliases=new Map<string,string>()
  for(const {id,name,parent,order} of groupRows(backup.groups)){
    const target=aliases.get(parent)??parent
    const existing=rows.find(row=>row.id===id)??rows.find(row=>row.parent===target&&row.name===name)
    aliases.set(id,existing?.id??id)
    if(!existing){
      groups.push({id,name,parent:target,order})
      rows.push({id,name,parent:target})
    }
  }
  const hosts=appendMissing(current.hosts,backup.hosts.map(host=>({...host,group:aliases.get(host.group)??host.group})),h=>h.id)
  const templates=current.firewallTemplates??[]
  const names=new Set(templates.map(t=>t.name))
  const merged=appendMissing(templates,backup.firewallTemplates??[],t=>t.id)
  const firewallTemplates=merged.map((t,i)=>i<templates.length?t:{...t,name:availableName(t.name,names,80)})
  return parseWorkspace({...current,groups,hosts,firewallTemplates,nginxTemplates:{...backup.nginxTemplates,...current.nginxTemplates},supervisorTemplate:current.supervisorTemplate??backup.supervisorTemplate})
}

type Entry={id:string;name:string;username?:string;kind:string;revision?:number;password?:string;privateKey?:string;passphrase?:string;publicKey?:string}
type Binding={hostId:string;endpoint:string;credential:string;alternates?:string[]}

// The incoming and effective key sets must agree. Never send either set to the UI.
export class MergeKeys {
  sourceHardware=new Map<string,StoredResidentCredential>()
  hardware=new Map<string,StoredResidentCredential>()
  sourceKeys=new Map<string,Entry>()
  keys=new Map<string,Entry>()

  hardwareProblem(id:string, incoming=true){
    const key=this.hardware.get(id)
    const source=incoming?this.sourceHardware.get(id):key
    if(!source || !key)return '缺少钥匙记录'
    if(!source.application.startsWith('ssh:') || source.application!==key.application || source.username!==key.username)
      return '用途或凭据账号不一致'
    if(!source.publicKey?.startsWith('sk-') || source.publicKey!==key.publicKey)return '公钥缺失或不一致'
    if((source.deviceSerial && key.deviceSerial && source.deviceSerial!==key.deviceSerial) ||
        (source.handle && source.handle!==key.handle))return '设备或凭据引用不一致'
    return ''
  }

  gatewayProblem(id:string){
    if(isFidoReference(id))return this.hardwareProblem(id)
    const fingerprint=(entry?:Entry)=>{
      if(entry?.kind!=='key'||!entry.privateKey||!entry.publicKey)return
      const encoded=entry.publicKey.trim().split(/\s+/)[1]
      if(!encoded)return
      const bytes=Buffer.from(encoded,'base64')
      if(!bytes.length || bytes.toString('base64')!==encoded)return
      return createHash('sha256').update(bytes).digest('hex')
    }
    const source=fingerprint(this.sourceKeys.get(id))
    return source && source===fingerprint(this.keys.get(id)) ? '' : '密钥缺失或公钥指纹不一致'
  }
}

function conflict(stats:MergeSummary,host:string,type:string,reason:string,action='跳过，请重新关联'){
  stats.conflicts++
  stats.details.push({host,type,reason,action})
}

// Check endpoints before resolving collisions. Keep existing, intentional historical logins.
function mergeReferences<T extends {hostId:string}>(local:T[], backup:T[], valid:(row:T)=>boolean,
  resolve:(row:T,incoming:boolean)=>T|undefined, stats:MergeSummary){
  const kept:T[]=[]
  const used=new Set<string>()
  for(const [rows,incoming] of [[local,false],[backup,true]] as const){
    for(const row of rows){
      const result=valid(row)&&!used.has(row.hostId)?resolve(row,incoming):undefined
      if(!result){if(incoming)stats.skipped++;else stats.removed++;continue}
      used.add(row.hostId)
      kept.push(result)
      if(incoming)stats.added++
    }
  }
  return kept
}

export function mergeBackupDocument(name:FileName, local:string|undefined, incoming:string,
  hosts:Map<string,Host>, stats:MergeSummary, keys:MergeKeys):string {
  if(local===incoming && name!==rootPasswordDocument && name!=='credentials-v1.json' && name!==fidoDocument && name!==rdpKeysDocument)return incoming
  const current=local===undefined?undefined:JSON.parse(local)
  const backup=JSON.parse(incoming)
  switch(name){
    case 'workspace-v1.json':
      return JSON.stringify(workspace(local,incoming))
    case 'credentials-v1.json': {
      const entries:Entry[]=current?.entries??[]
      const names=new Set(entries.map(e=>e.name))
      const merged=appendMissing<Entry>(entries,backup.entries,e=>e.id)
      keys.keys=new Map(merged.map(e=>[e.id,e]))
      keys.sourceKeys=new Map((backup.entries as Entry[]).map(e=>[e.id,e]))
      const originals=new Map(entries.map(e=>[e.id,e]))
      const changed=new Set<string>()
      for(const source of backup.entries as Entry[]){
        const local=originals.get(source.id)
        if(local && (local.username!==source.username || local.kind!==source.kind ||
            (local.revision??0)!==(source.revision??0) || local.password!==source.password ||
            local.privateKey!==source.privateKey || local.passphrase!==source.passphrase))changed.add(source.id)
      }
      const bindings=mergeReferences<Binding>(current?.bindings??[],backup.bindings,b=>{
        const host=hosts.get(b.hostId)
        return !!host && host.protocol!=='serial' && credentialEndpoint(host)===b.endpoint
      },(b,incoming)=>{
        const host=hosts.get(b.hostId)!
        if(!isFidoReference(b.credential)){
          if(!incoming || !changed.has(b.credential)&&!b.alternates?.some(id=>changed.has(id)))return b
          const type=host.protocol==='rdp'?'RDP 登录':host.auth==='key'?'SSH 密钥':'SSH 密码'
          conflict(stats,host.name,type,'凭据账号、类型、版本或认证内容有变化')
          return
        }
        const problem=!isSshHost(host)||host.auth!=='key'?'主机认证方式不匹配':keys.hardwareProblem(b.credential,incoming)
        if(problem){
          conflict(stats,host.name,'FIDO2 主钥匙',problem,incoming?'跳过，请确认登录钥匙':'移除失效关联，请重新确认')
          return
        }
        const alternates=b.alternates?.filter(id=>!keys.hardwareProblem(id,incoming))
        if(alternates && alternates.length!==b.alternates!.length){
          conflict(stats,host.name,'FIDO2 备用钥匙','备用引用缺失或不匹配','仅保留有效钥匙')
          return {...b,alternates:alternates.length?alternates:undefined}
        }
        return b
      },stats)
      return JSON.stringify({version:1,entries:merged.map((e,i)=>i<entries.length?e:{...e,name:availableName(e.name,names,120)}),bindings})
    }
    case 'snippets-v1.json': {
      const entries=parseSnippets(current?.entries??[])
      const commands=new Set(entries.map(e=>e.command))
      const incomingEntries=parseSnippets(backup.entries).filter(e=>!commands.has(e.command))
      return JSON.stringify({version:1,entries:appendMissing(entries,incomingEntries,e=>e.id)})
    }
    case fidoDocument: {
      const source=parseFidoCredentials(incoming)
      const entries=appendMissing(local?parseFidoCredentials(local):[],source,e=>e.id)
      keys.sourceHardware=new Map(source.map(e=>['fido:'+e.id,e]))
      keys.hardware=new Map(entries.map(e=>['fido:'+e.id,e]))
      return JSON.stringify({version:1,entries})
    }
    case rootPasswordDocument:
      return JSON.stringify(mergeReferences(parseRootPasswords(local),parseRootPasswords(incoming),row=>{
        const host=hosts.get(row.hostId)
        return !!host && sameServer(row,host)
      },row=>row,stats))
    case 'known-hosts-v1.json':
      return JSON.stringify({...backup,...current})
    case rdpKeysDocument: {
      const profiles=local?parseRdpKeyProfiles(local):{}
      const names=new Map([...hosts.values()].filter(h=>h.protocol==='rdp').map(h=>[gatewayIdentity(h.address,h.port,h.username,h.domain),h.name]))
      for(const [endpoint,profile] of Object.entries(parseRdpKeyProfiles(incoming))){
        if(profiles[endpoint]){stats.skipped++;continue}
        const ids=profile.ids.filter(id=>!keys.gatewayProblem(id))
        if(ids.length!==profile.ids.length){
          conflict(stats,names.get(endpoint)??'未关联的远程桌面','RDP 网关','密钥缺失或身份不一致',
            ids.length?'只导入匹配的密钥':'跳过，请重新配置')
        }
        if(!ids.length){stats.skipped++;continue}
        profiles[endpoint]={...profile,ids,lastLoginKey:profile.lastLoginKey && ids.includes(profile.lastLoginKey)?profile.lastLoginKey:undefined}
        stats.added++
      }
      return JSON.stringify(profiles)
    }
    case 'known-rdp-certificates-v1.json': {
      const entries=appendMissing(current?certificates(current):[],certificates(backup),e=>JSON.stringify([e.host,e.port]))
      const store={version:1,entries}
      certificates(store)
      return JSON.stringify(store)
    }
    case 'host-systems-v1.json': {
      const systems={...parseHostSystems(Buffer.from(incoming)),...current?.systems}
      const merged=JSON.stringify({version:1,systems})
      parseHostSystems(Buffer.from(merged))
      return merged
    }
    case apiVariablesDocument: return local ?? '[]'
    case apiDocument: {
      const target=readApiLibrary(local), source=readApiLibrary(incoming)
      target.groups=[...new Set([...target.groups,...source.groups])]
      target.saved=appendMissing(target.saved,source.saved,row=>row.id)
      return JSON.stringify(target)
    }
    case sourcesDocument: {
      const items=appendMissing(readSources(local),readSources(incoming),row=>row.id)
      return JSON.stringify({version:1,items})
    }
    case teamDocument: {
      const target=readTeamProfiles(local)
      const items=appendMissing(target,readTeamProfiles(incoming),workspaceKey)
      const ids=new Set(target.map(row=>row.id))
      for(const row of items.slice(target.length)){
        if(ids.has(row.id))row.id=randomUUID()
        ids.add(row.id)
      }
      return JSON.stringify({version:1,items})
    }
    case vmrackDocument: {
      const target=readVmrackRecord(local),source=readVmrackRecord(incoming)
      if(!target.accounts.length)return source.accounts.length?incoming:local??incoming
      const accounts=appendMissing(target.accounts,source.accounts,vmrackAccountKey)
      if(accounts.length===target.accounts.length)return local!
      const ids=new Set(target.accounts.map(a=>a.revision))
      for(const account of accounts.slice(target.accounts.length)){
        if(ids.has(account.revision))account.revision=randomUUID()
        ids.add(account.revision)
      }
      return JSON.stringify({...target,revision:randomUUID(),accounts})
    }
  }
}
