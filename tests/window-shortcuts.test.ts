import { expect,it } from 'vitest'
import { isTerminalSearchShortcut, isWindowsTerminalPaste, resolveWindowPlatform, windowShortcutLabel } from '../src/shared/window'
it('leaves Windows Ctrl+V and Ctrl+Shift+V to native paste, preserving other terminal input',()=>{
 const key={type:'keydown',key:'v',code:'KeyV',ctrlKey:true,shiftKey:false,metaKey:false,altKey:false,isComposing:false}
 expect(isWindowsTerminalPaste('win32',key)).toBe(true)
 expect(isWindowsTerminalPaste('win32',{...key,key:'V',shiftKey:true})).toBe(true)
 expect(isWindowsTerminalPaste('win32',{...key,code:''})).toBe(true)
 for(const extra of [{ctrlKey:false},{altKey:true},{metaKey:true},{isComposing:true},{type:'keyup'},{code:'KeyC',key:'c'}]){
  expect(isWindowsTerminalPaste('win32',{...key,...extra})).toBe(false)
 }
 expect(isWindowsTerminalPaste('darwin',key)).toBe(false)
 expect(isWindowsTerminalPaste('linux',key)).toBe(false)
})
it('keeps macOS Ctrl+Cmd+F for fullscreen and accepts plain search accelerators',()=>{
 const key={key:'f',metaKey:false,ctrlKey:false,altKey:false,shiftKey:false}
 expect(isTerminalSearchShortcut({...key,metaKey:true})).toBe(true)
 expect(isTerminalSearchShortcut({...key,ctrlKey:true})).toBe(true)
 expect(isTerminalSearchShortcut({...key,metaKey:true,ctrlKey:true})).toBe(false)
 expect(isTerminalSearchShortcut({...key,metaKey:true,shiftKey:true})).toBe(false)
 expect(isTerminalSearchShortcut({...key,metaKey:true,altKey:true})).toBe(false)
 expect(isTerminalSearchShortcut(key)).toBe(false)
})
it('uses the native desktop platform before browser preview detection',()=>{
 expect(resolveWindowPlatform('win32','MacIntel')).toBe('win32')
 expect(resolveWindowPlatform('darwin','Win32')).toBe('darwin')
 expect(resolveWindowPlatform('linux','MacIntel')).toBe('linux')
 expect(resolveWindowPlatform('freebsd','MacIntel')).toBe('other')
 expect(resolveWindowPlatform(undefined,'MacIntel')).toBe('darwin')
 expect(resolveWindowPlatform(undefined,'Win32')).toBe('win32')
 expect(resolveWindowPlatform(undefined,'Linux x86_64')).toBe('linux')
 expect(resolveWindowPlatform(undefined,'')).toBe('other')
})
it('labels macOS and Windows shortcuts in their native notation',()=>{
 expect(windowShortcutLabel('darwin','K')).toBe('⌘ K')
 expect(windowShortcutLabel('darwin','L',true)).toBe('⌘⇧L')
 expect(windowShortcutLabel('win32','K')).toBe('Ctrl+K')
 expect(windowShortcutLabel('win32','L',true)).toBe('Ctrl+Shift+L')
 expect(windowShortcutLabel('linux',',')).toBe('Ctrl+,')
})
