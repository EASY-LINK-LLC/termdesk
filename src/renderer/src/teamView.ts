import {computed,ref,watch,type ComputedRef} from 'vue'
import {notify} from './tips'
import {securityState} from './security'

export function pageItems<T>(all:ComputedRef<T[]>,limit:number){
  const page=ref(1)
  const pages=computed(()=>Math.max(1,Math.ceil(all.value.length/limit)))
  const items=computed(()=>all.value.slice((page.value-1)*limit,page.value*limit))
  watch(pages,max=>{page.value=Math.min(page.value,max)})
  return {page,pages,items}
}
export function teamError(error:unknown){
  return error instanceof Error?error.message.replace(/^Error invoking remote method '[^']+': (Error: )?/,''):'团队服务不可用'
}
export function reportTeamError(error:unknown){
  if(!securityState.locked)notify(teamError(error),'error')
}
export function teamTime(utc:string){return new Date(utc).toLocaleString()}
export function teamBytes(n:number){
  if(n<1024)return n+' B'
  if(n<1024*1024)return (n/1024).toFixed(1)+' KiB'
  if(n<1024*1024*1024)return (n/1024/1024).toFixed(1)+' MiB'
  return (n/1024/1024/1024).toFixed(1)+' GiB'
}

// Only presentation and controls cross into the window tab strip. Team
// credentials and session ownership stay in the cached team workspace.
export interface TeamTerminalTab {
  team:true
  id:string
  name:string
  label:string
  connected:boolean
  close:()=>void
  focus:()=>void
}
