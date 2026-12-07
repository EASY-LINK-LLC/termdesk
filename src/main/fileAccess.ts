import { sep } from 'node:path'
import { localPathKey } from './localPaths'

export interface FileAccess { store:string; path:string; write:boolean }
export function localAccess(path:string,write:boolean):FileAccess{
 const key=localPathKey(path).split(sep).join('/')
 return {store:'local',path:process.platform==='darwin'?key.normalize('NFC').toLowerCase():key,write}
}

// All workspace windows share this table. A directory operation also owns its descendants.
const active=new Set<FileAccess>()
export function reserveFileAccess(paths:FileAccess[]){
 for(const path of paths){
  for(const other of active){
   if(path.store!==other.store||(!path.write&&!other.write))continue
   if(path.path===other.path||path.path.startsWith(other.path+'/')||other.path.startsWith(path.path+'/')){
    throw new Error('目标路径正在被其他文件操作使用，请等待完成后重试')
   }
  }
 }
 for(const path of paths)active.add(path)
 return ()=>{for(const path of paths)active.delete(path)}
}
