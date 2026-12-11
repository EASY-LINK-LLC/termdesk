import {afterEach,expect,it,vi} from 'vitest'

const key='termdesk-terminal-preferences-v1'
async function openSettings(theme){
 const store=new Map([[key,JSON.stringify({theme,fontSize:18})]])
 vi.stubGlobal('localStorage',{getItem:(k)=>store.get(k)??null,setItem:(k,v)=>store.set(k,v)})
 vi.stubGlobal('window',{addEventListener:vi.fn()})
 vi.resetModules()
 return {...await import('../src/renderer/src/terminalPreferences'),store}
}
afterEach(()=>vi.unstubAllGlobals())

it.each(['dark','light'])('migrates a prefixed %s preference without changing the font size',async mode=>{
 const {store,terminalPreferences,terminalThemes,applySkin}=await openSettings('legacy-'+mode)
 expect(terminalThemes.map(t=>t.name)).toEqual(['Dark','Light','Pro','Night Owl','Monokai'])
 expect(terminalPreferences.value).toEqual({theme:mode,fontSize:18})
 expect(JSON.parse(store.get(key))).toEqual({theme:mode,fontSize:18})
 const root={dataset:{},style:{setProperty:vi.fn()}}
 vi.stubGlobal('document',{documentElement:root})
 applySkin(terminalPreferences.value.theme)
 expect(root.dataset).toEqual({theme:mode,skin:mode})
})
it.each(['dark','light','night-owl','pro','monokai'])('keeps the current %s preference',async theme=>{
 expect((await openSettings(theme)).terminalPreferences.value).toEqual({theme,fontSize:18})
})
it('uses dark for an unknown palette',async()=>{
 expect((await openSettings('unknown')).terminalPreferences.value.theme).toBe('dark')
})

it('imports legacy Windows appearance settings once and restores them after clearing the local cache',async()=>{
 const browserStore=new Map([[key,JSON.stringify({theme:'legacy-light',fontSize:18})]])
 vi.stubGlobal('localStorage',{
  getItem:k=>browserStore.get(k)??null,setItem:(k,v)=>browserStore.set(k,v),removeItem:k=>browserStore.delete(k)
 })
 let roaming=null
 const terminalSettings={read:()=>roaming,write:value=>{roaming=value;return true}}
 vi.stubGlobal('window',{termdesk:{terminalSettings},addEventListener:vi.fn()})
 vi.resetModules()
 const page=await import('../src/renderer/src/terminalPreferences')
 expect(page.terminalPreferences.value).toEqual({theme:'light',fontSize:18})
 expect(browserStore.has(key)).toBe(false)
 page.terminalPreferences.value.fontSize=20
 await (await import('vue')).nextTick()
 expect(JSON.parse(roaming)).toEqual({theme:'light',fontSize:20})
 browserStore.clear()
 vi.resetModules()
 const reopened=await import('../src/renderer/src/terminalPreferences')
 expect(reopened.terminalPreferences.value).toEqual({theme:'light',fontSize:20})
})
