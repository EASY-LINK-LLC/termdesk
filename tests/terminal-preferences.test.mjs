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
