import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { createEmptyWorkspace, parseWorkspace } from '../shared/model'
import { groupRows, type HostGroup } from '../shared/hostGroups'
import { parseSnippets } from '../shared/snippets'
import { readVmrackRecord, vmrackDocument } from './vmrack'
import { parseRootPasswords, rootPasswordDocument } from './hostRootPasswords'
import { fidoDocument, parseFidoCredentials } from './fidoCredentials'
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
  for(const {id,name,parent} of groupRows(backup.groups)){
    const target=aliases.get(parent)??parent
    const existing=rows.find(row=>row.id===id)??rows.find(row=>row.parent===target&&row.name===name)
    aliases.set(id,existing?.id??id)
    if(!existing){
      groups.push({id,name,parent:target})
      rows.push({id,name,parent:target})
    }
  }
  const hosts=appendMissing(current.hosts,backup.hosts.map(host=>({...host,group:aliases.get(host.group)??host.group})),h=>h.id)
  const templates=current.firewallTemplates??[]
  const names=new Set(templates.map(t=>t.name))
  const merged=appendMissing(templates,backup.firewallTemplates??[],t=>t.id)
  const firewallTemplates=merged.map((t,i)=>i<templates.length?t:{...t,name:availableName(t.name,names,80)})
  return parseWorkspace({...current,groups,hosts,firewallTemplates})
}

export function mergeBackupDocument(name:FileName, local:string|undefined, incoming:string):string {
  if(local===incoming)return incoming
  const current=local===undefined?undefined:JSON.parse(local)
  const backup=JSON.parse(incoming)
  switch(name){
    case 'workspace-v1.json':
      return JSON.stringify(workspace(local,incoming))
    case 'credentials-v1.json': {
      type Entry={id:string;name:string}
      const entries:Entry[]=current?.entries??[]
      const names=new Set(entries.map(e=>e.name))
      const merged=appendMissing<Entry>(entries,backup.entries,e=>e.id)
      const bindings=appendMissing<{hostId:string}>(current?.bindings??[],backup.bindings,b=>b.hostId)
      return JSON.stringify({version:1,entries:merged.map((e,i)=>i<entries.length?e:{...e,name:availableName(e.name,names,120)}),bindings})
    }
    case 'snippets-v1.json': {
      const entries=parseSnippets(current?.entries??[])
      const commands=new Set(entries.map(e=>e.command))
      const incomingEntries=parseSnippets(backup.entries).filter(e=>!commands.has(e.command))
      return JSON.stringify({version:1,entries:appendMissing(entries,incomingEntries,e=>e.id)})
    }
    case fidoDocument:
      return JSON.stringify({version:1,entries:appendMissing(local?parseFidoCredentials(local):[],parseFidoCredentials(incoming),e=>e.id)})
    case rootPasswordDocument:
      return JSON.stringify(appendMissing(parseRootPasswords(local),parseRootPasswords(incoming),e=>e.hostId))
    case 'known-hosts-v1.json':
      return JSON.stringify({...backup,...current})
    case rdpKeysDocument:
      return JSON.stringify({...parseRdpKeyProfiles(incoming),...current})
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
    case vmrackDocument: {
      const target=readVmrackRecord(local),source=readVmrackRecord(incoming)
      if(!target.accounts.length)return source.accounts.length?incoming:local??incoming
      const accounts=appendMissing(target.accounts,source.accounts,a=>a.accessKey)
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
