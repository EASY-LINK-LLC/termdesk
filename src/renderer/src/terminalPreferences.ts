import { ref, watch } from 'vue'
import { createSkinTokens } from './themeUi'
import type { ITheme, ITerminalOptions } from '@xterm/xterm'
export const terminalTypography={fontFamily:'"Source Code Pro", "SFMono-Regular", Consolas, monospace',fontWeight:400,fontWeightBold:700,lineHeight:1,letterSpacing:0} satisfies Pick<ITerminalOptions,'fontFamily'|'fontWeight'|'fontWeightBold'|'lineHeight'|'letterSpacing'>
export async function loadTerminalFonts(){
 // Load the bundled face before xterm measures cells; a late fallback swap changes wrapping.
 try{await Promise.all([document.fonts.load('400 14px "Source Code Pro"'),document.fonts.load('700 14px "Source Code Pro"'),document.fonts.load('italic 400 14px "Source Code Pro"')])}catch{/* The system monospace fallback remains available. */}
}
export interface TerminalTheme { id:string; name:string; addressColor:string; uiColor:string; colors:ITheme }
// Terminal and address highlight colors for the five built-in palettes.
export const terminalThemes:TerminalTheme[]=[
 {id:'dark',name:'Dark',addressColor:'#d2549a',uiColor:'#8d91a5',colors:{black:'#343851',red:'#f24e50',green:'#008463',yellow:'#eca855',blue:'#08639f',magenta:'#c13282',cyan:'#2091f6',white:'#e2e3e8',brightBlack:'#8d91a5',brightRed:'#ff7375',brightGreen:'#3ed7be',brightYellow:'#fdc47d',brightBlue:'#6ba0c3',brightMagenta:'#ff7dc5',brightCyan:'#44a7ff',brightWhite:'#ffffff',background:'#141729',foreground:'#21b568',cursor:'#21b568',selectionBackground:'#21b56880'}},
 {id:'light',name:'Light',addressColor:'#ee0064',uiColor:'#6c797e',colors:{black:'#141729',red:'#f24e50',green:'#198c51',yellow:'#ab6918',blue:'#004878',magenta:'#8f3c91',cyan:'#2091f6',white:'#eeeeee',brightBlack:'#3e4257',brightRed:'#ff7375',brightGreen:'#21b568',brightYellow:'#fdc47d',brightBlue:'#1d6da2',brightMagenta:'#ff7dc5',brightCyan:'#44a7ff',brightWhite:'#ffffff',background:'#d5dde0',foreground:'#32364a',cursor:'#32364a',selectionBackground:'#32364a80'}},
 {id:'pro',name:'Pro',addressColor:'#d2549a',uiColor:'#9d9d9d',colors:{black:'#2e2e2e',red:'#c93434',green:'#348e48',yellow:'#e09e00',blue:'#002bc7',magenta:'#e235ff',cyan:'#3fc1dd',white:'#d0cfcf',brightBlack:'#5b5b5b',brightRed:'#ff6767',brightGreen:'#31ff31',brightYellow:'#ffdca8',brightBlue:'#4465da',brightMagenta:'#ff5fc8',brightCyan:'#8debff',brightWhite:'#e6e6e6',background:'#000000',foreground:'#f2f2f2',cursor:'#4d4d4d',selectionBackground:'#f2f2f280'}},
 {id:'night-owl',name:'Night Owl',addressColor:'#d2549a',uiColor:'#6d90ad',colors:{black:'#072945',red:'#ef5350',green:'#22da6e',yellow:'#c5e478',blue:'#82aaff',magenta:'#c792ea',cyan:'#21c7a8',white:'#e1f1ff',brightBlack:'#575656',brightRed:'#ff7472',brightGreen:'#40fa8d',brightYellow:'#ffeb95',brightBlue:'#a0beff',brightMagenta:'#daa4ff',brightCyan:'#7fdbca',brightWhite:'#ffffff',background:'#011627',foreground:'#d6deeb',cursor:'#80a4c2',selectionBackground:'#d6deeb80'}},
 {id:'monokai',name:'Monokai',addressColor:'#d2549a',uiColor:'#86899a',colors:{black:'#1a1a1a',red:'#dd0056',green:'#92d526',yellow:'#fd971f',blue:'#874deb',magenta:'#ea095a',cyan:'#48bfd8',white:'#c4c5b5',brightBlack:'#625e4c',brightRed:'#ff3382',brightGreen:'#a6f12f',brightYellow:'#e0d561',brightBlue:'#9d65ff',brightMagenta:'#ff116d',brightCyan:'#58d1eb',brightWhite:'#f6f6ef',background:'#0c0c0c',foreground:'#d9d9d9',cursor:'#fc971f',selectionBackground:'#d9d9d980'}}
]
const key='termdesk-terminal-preferences-v1'
const settings=window.termdesk?.terminalSettings
function load(){
 try{
  const stored=settings?.read()
  const previous=stored ?? localStorage.getItem(key)
  const saved=JSON.parse(previous||'{}')
  // Older versions stored the two base themes as a prefixed dark/light ID.
  const legacy=typeof saved?.theme==='string' && /^[a-z]+-(dark|light)$/.exec(saved.theme)
  const theme=terminalThemes.find(t=>t.id===saved?.theme)?.id || (legacy ? legacy[1] : 'dark')
  const fontSize=Number.isInteger(saved?.fontSize)&&saved.fontSize>=10&&saved.fontSize<=24?saved.fontSize:14
  if(settings && !stored && previous){
   if(settings.write(JSON.stringify({theme,fontSize})))localStorage.removeItem(key)
  }else if(!settings && legacy){
   try{localStorage.setItem(key,JSON.stringify({...saved,theme}))}catch{/* A read-only store still permits loading preferences. */}
  }
  return {theme,fontSize}
 }catch{return {theme:'dark',fontSize:14}}
}
export const terminalPreferences=ref(load())
watch(terminalPreferences,value=>{
 try{
  if(settings){
   if(settings.write(JSON.stringify(value)))localStorage.setItem(key+'-revision',crypto.randomUUID())
  }else localStorage.setItem(key,JSON.stringify(value))
 }catch{/* Preferences remain usable when storage is unavailable. */}
},{deep:true})
window.addEventListener('storage',event=>{if(event.key===(settings?key+'-revision':key)){const value=load();if(value.theme!==terminalPreferences.value.theme||value.fontSize!==terminalPreferences.value.fontSize)terminalPreferences.value=value}})

export function terminalRenderTheme(theme:TerminalTheme):ITheme{
 const ui=theme.uiColor
 return{...theme.colors,scrollbarSliderBackground:ui+'40',scrollbarSliderHoverBackground:ui+'70',scrollbarSliderActiveBackground:ui+'99'}
}
export function terminalRenderOptions(theme:TerminalTheme):Pick<ITerminalOptions,'theme'|'drawBoldTextInBrightColors'>{
 // Bold changes the font weight while explicit bright ANSI indices stay distinct.
 return{theme:terminalRenderTheme(theme),drawBoldTextInBrightColors:false}
}
export function terminalSearchDecorations(theme:TerminalTheme){
 const ui=createSkinTokens(theme)
 return{matchBackground:ui.muted,activeMatchBackground:theme.colors.selectionBackground!,matchOverviewRuler:ui.primary,activeMatchColorOverviewRuler:theme.addressColor}
}
export function applySkin(id:string){
 const theme=terminalThemes.find(t=>t.id===id)||terminalThemes[0],root=document.documentElement
 root.dataset.theme=theme.id==='light'?'light':'dark';root.dataset.skin=theme.id
 const tokens=createSkinTokens(theme)
 for(const [name,value] of Object.entries(tokens))root.style.setProperty('--'+name,value)
 // Native Windows caption buttons share the app's title bar, including while locked.
 if(window.termdesk?.window?.platform==='win32')void window.termdesk.window.setTitleBarColors?.({color:tokens.background,symbolColor:tokens['muted-foreground']}).catch(()=>{})
}
