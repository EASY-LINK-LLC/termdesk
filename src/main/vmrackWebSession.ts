import {randomUUID} from 'node:crypto'
import {BrowserWindow,session} from 'electron'
import type {VmrackRegion} from '../shared/vmrack'
import {vmrackSites} from './vmrack'

async function signIn(parent:BrowserWindow,web:Electron.Session,signal:AbortSignal,{sso,console:consoleOrigin}:ReturnType<typeof vmrackSites>){
  if(signal.aborted||parent.isDestroyed())return false
  const child=new BrowserWindow({parent,modal:true,width:1000,height:740,autoHideMenuBar:true,
    title:'VMRack 登录 · '+new URL(sso).host,webPreferences:{session:web,nodeIntegration:false,contextIsolation:true,sandbox:true,devTools:false}})
  child.setMenu(null)
  const wc=child.webContents
  wc.setWindowOpenHandler(()=>({action:'deny'}))
  wc.on('page-title-updated',e=>e.preventDefault())
  const allow=(event:Electron.Event,url:string)=>{
    if(![sso,consoleOrigin].includes(new URL(url).origin))event.preventDefault()
  }
  wc.on('will-navigate',allow)
  wc.on('will-redirect',allow)
  const close=()=>{if(!child.isDestroyed())child.destroy()}
  signal.addEventListener('abort',close,{once:true})
  try{
    return await new Promise<boolean>((resolve,reject)=>{
      child.once('closed',()=>resolve(false))
      wc.once('render-process-gone',()=>reject(new Error('VMRack 登录窗口意外关闭')))
      wc.on('did-navigate',(_e,url)=>{
        if(new URL(url).origin===consoleOrigin)resolve(true)
      })
      const failed=()=>reject(new Error('无法打开 VMRack 官网登录页，请检查网络后重试'))
      wc.on('did-fail-load',(_e,code,_description,_url,main)=>{if(main&&code!==-3)failed()})
      void child.loadURL(sso+'/sign-in?redirect='+encodeURIComponent(consoleOrigin+'/')).catch(failed)
    })
  }finally{signal.removeEventListener('abort',close);close()}
}

export type WebFetch=(url:string,init:RequestInit)=>Promise<Response>

// Each operation owns a temporary cookie jar. No site credentials cross IPC.
export async function withVmrackLogin<T>(parent:BrowserWindow,region:VmrackRegion,signal:AbortSignal,run:(send:WebFetch)=>Promise<T>):Promise<T|undefined>{
  const sites=vmrackSites(region)
  const web=session.fromPartition('vmrack-login-'+randomUUID(),{cache:false})
  web.setPermissionRequestHandler((_contents,_permission,callback)=>callback(false))
  web.setPermissionCheckHandler(()=>false)
  web.on('will-download',event=>event.preventDefault())
  try{
    if(!await signIn(parent,web,signal,sites)||signal.aborted)return undefined
    return await run((url,init)=>{
      if(new URL(url).origin!==sites.api)throw new Error('VMRack 登录环境不匹配')
      return web.fetch(url,init)
    })
  }finally{
    await Promise.allSettled([web.clearData().catch(()=>web.clearStorageData()),web.closeAllConnections()])
  }
}
