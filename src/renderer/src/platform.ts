import { resolveWindowPlatform, windowShortcutLabel } from '../../shared/window'

export const platform=resolveWindowPlatform(window.termdesk?.window?.platform,navigator.platform)
export const isMac=platform==='darwin'
export const windowsTitleBarOverlay=platform==='win32'&&Boolean(window.termdesk?.window?.setTitleBarColors)
export const shortcutLabel=(key:string,shift=false)=>windowShortcutLabel(platform,key,shift)
