// Pure service-side rules. No window bindings, sockets or filesystem access.
import {mergeBackupDocument,MergeKeys} from '../../src/main/mergeBackup'
import {requestBody} from '../../src/main/operations'
import {mergeWorkspace} from '../../src/shared/workspaceMerge'
import {parseWorkspace} from '../../src/shared/model'
import {parseSerialSettings} from '../../src/shared/serial'
import {parseHistory} from '../../src/main/history'
import {parseHostSystems} from '../../src/main/hostSystems'
import {parseFidoCredentials,rememberFidoCredentials} from '../../src/main/fidoCredentials'
import {parseSnippets} from '../../src/shared/snippets'
import {readVmrackRecord} from '../../src/main/vmrack'
import {parseRootPasswords,rootPasswordDocument,sameServer} from '../../src/main/hostRootPasswords'
import {parseRdpKeyProfiles,rdpKeysDocument} from '../../src/shared/rdpKeys'
import {validateLegacy} from '../../src/main/security'
import {rdpPortScript} from 'port-script'
import {parseStore} from './rules-api'
function validate(name:string,text:string) {
 const v=JSON.parse(text)
 switch(name){
 case 'workspace-v1.json':parseWorkspace(v);break
 case 'credentials-v1.json':case 'snippets-v1.json':validateLegacy(text,name);break
 case 'host-systems-v1.json':parseHostSystems(Buffer.from(text));break
 case 'fido-credentials-v1.json':parseFidoCredentials(text);break
 case 'known-rdp-certificates-v1.json':parseStore(v);break
 case 'vmrack-v1.json':readVmrackRecord(text);break
 case rootPasswordDocument:parseRootPasswords(text);break
 case rdpKeysDocument:parseRdpKeyProfiles(text);break
 case 'known-hosts-v1.json':if(!v||typeof v!=='object'||Array.isArray(v)||Object.values(v).some(p=>typeof p!=='string'))throw Error();break
 default:throw Error()
 }
}
function merge({incoming,local}){
 const stats={added:0,skipped:0,removed:0,conflicts:0,details:[]}, keys=new MergeKeys(), hosts=new Map(),changes={}
 const apply=name=>{
  let value=incoming[name]
  if(!value&&local[name])value={'fido-credentials-v1.json':'{"version":1,"entries":[]}',[rootPasswordDocument]:'[]','credentials-v1.json':'{"entries":[],"bindings":[]}'}[name]
  if(!value)return
  const result=mergeBackupDocument(name,local[name],value,hosts,stats,keys)
  if(result!==local[name]){validate(name,result);changes[name]=result}
 }
 const workspace='workspace-v1.json'
 apply(workspace)
 const data=changes[workspace]??local[workspace]
 if(data)for(const host of parseWorkspace(JSON.parse(data)).hosts)hosts.set(host.id,host)
 const first=[workspace,'fido-credentials-v1.json','credentials-v1.json']
 for(const name of first.slice(1))apply(name)
 for(const name of new Set([...Object.keys(incoming),...Object.keys(local)]))if(!first.includes(name))apply(name)
 return {stats,changes}
}
export function run(text:string){
 const {kind,args}=JSON.parse(text)
 switch(kind){
 case 'host':return JSON.stringify(parseWorkspace({version:1,hosts:[args],groups:args?.group?[args.group]:[],theme:'dark',demo:false}).hosts[0])
 case 'readWorkspace':return JSON.stringify(parseWorkspace(args))
 case 'retainedRoots':{
  const hosts=new Map(parseWorkspace(args.workspace).hosts.map(h=>[h.id,h]))
  const records=parseRootPasswords(args.roots)
  const retained=records.filter(r=>{const host=hosts.get(r.hostId);return host&&sameServer(r,host)})
  return JSON.stringify(records.length===retained.length?null:retained)
 }
 case 'workspace':return JSON.stringify(mergeWorkspace(parseWorkspace(args.base),parseWorkspace(args.edit),parseWorkspace(args.current)))
 case 'validate':for(const [name,value] of Object.entries(args))validate(name,value as string);return 'true'
 case 'rememberFido':{
  let value=JSON.stringify(args.previous)
  rememberFidoCredentials({read:()=>value,write:(_,next)=>{value=next}},args.entries)
  parseFidoCredentials(value)
  return value
 }
 case 'merge':return JSON.stringify(merge(args))
 case 'rdpPort':return JSON.stringify(rdpPortScript(args.current,args.next))
 case 'serial':return JSON.stringify(parseSerialSettings(args))
 case 'history':return JSON.stringify(parseHistory(args.text,args.truncated))
 case 'operation':return requestBody(args.kind,args.input)
 }
 throw Error()
}
export {platform} from './platform'
export {sessionRules} from './session-rules'

export {recordRules} from './record-rules'
