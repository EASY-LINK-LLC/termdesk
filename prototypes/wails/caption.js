// Wails owns the native frame. Fill the same 138 × 48 overlay reserved by
// the existing Windows renderer; no changes to Vue or the tab layout.
import {Call} from '/wails/runtime.js'
export function windowsCaption(){
 const bar=document.createElement('div')
 bar.className='td-native-caption'
 const style=document.createElement('style')
 style.textContent=`
 .td-native-caption{position:fixed;right:0;top:0;z-index:2147483647;display:flex;height:48px;width:138px;--wails-draggable:no-drag}
 .td-native-caption button{padding:0;border:none;display:grid;place-items:center;width:46px;color:inherit;background:transparent}
 .td-native-caption button:hover{background:color-mix(in srgb,currentColor 12%,transparent)}
 .td-native-caption button:last-child:hover{background:#c42b1c;color:white}
 :root[data-window-fullscreen="true"] .td-native-caption{display:none}
 .td-native-caption svg{width:12px;height:12px;fill:none;stroke:currentColor;stroke-width:1}
 `
 document.head.append(style)
 const send=action=>Call.ByName('main.Desktop.Invoke','window:caption',JSON.stringify([action]),[])
 for(const [action,label,path] of [['min','最小化','M1 6.5h10'],['max','最大化','M1.5 1.5h9v9h-9z'],['close','关闭','M1 1L11 11M11 1L1 11']]){
  const button=document.createElement('button')
  button.type='button'
  button.setAttribute('aria-label',label)
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg')
  svg.setAttribute('viewBox','0 0 12 12')
  const icon=document.createElementNS(svg.namespaceURI,'path')
  icon.setAttribute('d',path)
  svg.append(icon)
  button.append(svg)
  button.onclick=()=>void send(action)
  if(action==='max')window.addEventListener('resize',async()=>{
   const {value}=await send('state')
   icon.setAttribute('d',value?'M1.5 3.5h7v7h-7zM3.5 3V1.5h7v7H9':path)
   button.setAttribute('aria-label',value?'还原':label)
  })
  bar.append(button)
 }
 document.body.append(bar)
 return async ({color,symbolColor})=>{bar.style.backgroundColor=color;bar.style.color=symbolColor}
}
