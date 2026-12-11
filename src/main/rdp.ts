import type { DocumentStore } from './workspaceDatabase'
import { app } from 'electron'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { BrowserWindow } from 'electron'
export interface RdpRuntime {
 info():unknown
 invoke(method:string,value?:unknown):any
 setSuspended(value:boolean):void
 setObstructed(value:boolean):void
 startFileDrag(id:string):void
 dispose():Promise<void>
}
const require=createRequire(import.meta.url)
let trustStore:unknown
export function createRdpService(window:BrowserWindow,notify:(event:any)=>void,activity:()=>void,database?:DocumentStore):RdpRuntime {
 const temporaryRoot = app.getPath('temp')
 const sessionRoot = process.platform === 'win32' ? join(temporaryRoot, 'termdesk-rdp-' + process.pid) : join(temporaryRoot, 'termdesk-rdp', String(process.pid))
 const root=join(app.getAppPath(),'prototypes/rdp')
 const nativeRoot=app.isPackaged?join(process.resourcesPath,'rdp'):join(root,'native',process.platform==='win32'?'windows':'macos','out')
 const {createRdpRuntime}=require(join(root,'runtime.cjs'))
 trustStore??=require(join(root,'certificate-trust.cjs')).createCertificateTrustStore(join(app.getPath('userData'),'known-rdp-certificates-v1.json'),database)
 return createRdpRuntime({window,trustStore,selectOnConnect:false,notify,activity,helperTemp:process.platform==='win32'?temporaryRoot:undefined,helperFile:join(nativeRoot,process.platform==='win32'?'termdesk-rdp-host.exe':'termdesk-freerdp'),pasteboardFile:join(nativeRoot,'pasteboard.node'),dragBridgeFile:app.isPackaged?join(process.resourcesPath,'native/finder-drag.node'):join(app.getAppPath(),'native/finder-drag.node'),dataPath:join(sessionRoot,String(window.webContents.id),randomUUID()),trustFile:join(app.getPath('userData'),'known-rdp-certificates-v1.json')})
}
