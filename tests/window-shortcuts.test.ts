import { expect,it } from 'vitest'
import { isTerminalSearchShortcut, resolveWindowPlatform, windowShortcutLabel } from '../src/shared/window'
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
