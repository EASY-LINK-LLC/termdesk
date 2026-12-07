import type { Host } from './model'
export interface WindowGeometry { transitioning:boolean; minimized:boolean; fullscreen:boolean }
export interface WindowBootstrap { host?:Host }
export interface WindowTitleBarColors { color:string; symbolColor:string }
export interface WindowApi {
 readonly platform?:string
 setTitleBarColors?(colors:WindowTitleBarColors):Promise<void>
 bootstrap():Promise<WindowBootstrap>
 create():Promise<void>
 duplicate(host:Host):Promise<void>
 onGeometry(callback:(state:WindowGeometry)=>void):()=>void
}
export type WindowPlatform='darwin'|'win32'|'linux'|'other'
export function resolveWindowPlatform(desktopPlatform:string|undefined,browserPlatform:string):WindowPlatform{
 if(desktopPlatform)return desktopPlatform==='darwin'||desktopPlatform==='win32'||desktopPlatform==='linux'?desktopPlatform:'other'
 if(/Mac|iPhone|iPad|iPod/i.test(browserPlatform))return'darwin'
 if(/Win/i.test(browserPlatform))return'win32'
 if(/Linux/i.test(browserPlatform))return'linux'
 return'other'
}
export function windowShortcutLabel(platform:WindowPlatform,key:string,shift=false){
 return platform==='darwin'?(shift?'⌘⇧'+key:'⌘ '+key):'Ctrl+'+(shift?'Shift+':'')+key
}
export function isTerminalSearchShortcut(e:{key:string;metaKey:boolean;ctrlKey:boolean;altKey:boolean;shiftKey:boolean}){
 return e.key.toLowerCase()==='f'&&!e.altKey&&!e.shiftKey&&(e.metaKey!==e.ctrlKey)
}
