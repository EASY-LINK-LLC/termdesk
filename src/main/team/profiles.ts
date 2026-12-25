import {randomUUID} from 'node:crypto'
import type {DocumentStore} from '../workspaceDatabase'
import type {TeamProfile} from '../../shared/team'

export function teamOrigin(input:string){
  if(typeof input==='string'&&/^https:\/\/[a-zA-Z0-9.:[\]-]+\/[0-9a-f]{32}\/?$/.test(input)){
    try{
      const url=new URL(input)
      const supplied=input.split('/').slice(0,3).join('/').toLowerCase()
      if(url.hostname&&(url.origin===supplied||url.origin+':443'===supplied))return url.origin+url.pathname.replace(/\/$/,'')
    }catch{/* Report a fixed message without reflecting input. */}
  }
  throw new Error('请输入含专属入口路径的 HTTPS 服务地址')
}

export const teamDocument='team-workspaces-v1.json'
export interface SavedWorkspace {
  id:string
  address:string
  instance:string
  user:string
  note:string
  lastLogin:number
  password?:string
}
export const workspaceKey=(item:SavedWorkspace)=>JSON.stringify([item.address,item.instance,item.user])

function cleanNote(note:string){
  if(typeof note!=='string'||note.length>80||/[\u0000-\u001f\u007f]/.test(note))throw Error('请输入有效的工作区备注')
  return note.trim()
}
export function readTeamProfiles(text?:string):SavedWorkspace[]{
  if(text===undefined)return []
  try{
    const data=JSON.parse(text)
    if(data?.version!==1||!Array.isArray(data.items))throw Error()
    const ids=new Set<string>(),keys=new Set<string>()
    for(const row of data.items){
      if(typeof row.id!=='string'||!/^[a-f0-9-]{36}$/.test(row.id)||ids.has(row.id)||
        typeof row.instance!=='string'||!/^[a-f0-9]{32}$/.test(row.instance)||
        typeof row.user!=='string'||!/^[A-Za-z0-9_][A-Za-z0-9_.-]{0,63}$/.test(row.user)||
        teamOrigin(row.address)!==row.address||cleanNote(row.note)!==row.note||
        !Number.isSafeInteger(row.lastLogin)||row.lastLogin<=0||keys.has(workspaceKey(row))||
        (row.password!==undefined&&(typeof row.password!=='string'||!row.password||Buffer.byteLength(row.password)>256)))throw Error()
      ids.add(row.id)
      keys.add(workspaceKey(row))
    }
    return data.items
  }catch{throw Error('团队工作区记录无法读取，请检查本机数据库')}
}

export class TeamProfiles {
  constructor(private db:DocumentStore){}
  private read(){return readTeamProfiles(this.db.read(teamDocument))}
  private write(items:SavedWorkspace[]){
    this.db.write(teamDocument,JSON.stringify({version:1,items}))
  }
  list():TeamProfile[]{
    return this.read().sort((a,b)=>b.lastLogin-a.lastLogin).map(({id,address,user,note,lastLogin,password})=>({
      id,site:new URL(address).origin,user,note,lastLogin,hasPassword:!!password,
    }))
  }
  get(id:string,items=this.read()){
    const entry=items.find(row=>row.id===id)
    if(!entry)throw Error('工作区已变更，请刷新后重试')
    return entry
  }
  rename(id:string,note:string){
    const items=this.read()
    this.get(id,items).note=cleanNote(note)
    this.write(items)
    return this.list()
  }
  remove(id:string){
    const items=this.read()
    this.get(id,items)
    this.write(items.filter(row=>row.id!==id))
    return this.list()
  }
  save(address:string,instance:string,user:string,password?:string,expected?:string){
    const items=this.read()
    const old=items.find(row=>row.address===address&&row.instance===instance&&row.user===user)
    if(expected&&old?.id!==expected)throw Error('工作区已变更')
    const id=old&&old.password===password?old.id:randomUUID()
    const entry={id,address,instance,user,password,note:old?.note??'',lastLogin:Date.now()}
    this.write([entry,...items.filter(row=>row!==old)])
  }
  forgetPassword(address:string,instance:string,user:string){
    const items=this.read()
    const old=items.find(row=>row.address===address&&row.instance===instance&&row.user===user)
    if(old?.password){
      delete old.password
      this.write(items)
    }
  }
}
