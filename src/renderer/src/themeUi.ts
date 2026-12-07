import type { TerminalTheme } from './terminalPreferences'

const alpha=(color:string,opacity:number)=>color+Math.round(opacity*255).toString(16).padStart(2,'0')
function blend(background:string,color:string,opacity:number){
 return '#'+[1,3,5].map(offset=>Math.round(parseInt(background.slice(offset,offset+2),16)*(1-opacity)+parseInt(color.slice(offset,offset+2),16)*opacity).toString(16).padStart(2,'0')).join('')
}

/** Local Termius 9.40.1 neutral colors and terminal UI overlays; other skins reuse the same hierarchy. */
export function createSkinTokens(theme:TerminalTheme){
 const light=theme.id==='termius-light',dark=theme.id==='termius-dark',background=theme.colors.background!,foreground=theme.colors.foreground!,ui=theme.uiColor
 const surface=light?'#ffffff':dark?'#1d2033':blend(background,ui,.08)
 const workspace=light?'#edf1f2':surface
 const card=light?'#ffffff':dark?'#282b3d':blend(background,ui,.16)
 const muted=light?'#e6ebed':card
 const text=light?'#141729':dark?'#ffffff':foreground
 const formText=light?'#32364a':text,subtle=light?'#798c94':ui
 const border=alpha(subtle,.25),hover=alpha(ui,.1)
 const fileSurface=light?'#f7f9fa':card,fileHover=light?'#e6ebed':dark?'#3e4257':blend(background,ui,.35)
 const primary='#2091f6'
 return{
  background,foreground:text,surface,card,muted,'muted-foreground':subtle,border,primary,'primary-hover':'#58adf8','primary-foreground':'#ffffff','primary-soft':alpha(primary,.15),
  success:'#21b568',warning:'#f8aa4b',destructive:'#f25e61','destructive-foreground':'#ffffff',terminal:background,ring:primary,overlay:light?'#14172980':'#00000080',
  'workspace-background':workspace,'sidebar-background':light?workspace:surface,'host-card-hover':blend(card,ui,.1),'control-background':alpha(ui,.1),'control-hover':alpha(ui,.2),'input-border':alpha(ui,.15),'input-hover-border':alpha(ui,.5),hover,
  'dialog-background':surface,'dialog-header-background':surface,'dialog-foreground':formText,
  // Menus are opaque surfaces; their items retain transparent overlays on that surface.
  popover:blend(background,ui,.15),'popover-foreground':text,'popover-border':'transparent','popover-shadow':'0 15px 30px #00000026','menu-hover':hover,'menu-hover-foreground':text,'menu-divider':alpha(ui,.5),'menu-adornment':alpha(ui,.2),
  'toolbar-background':blend(background,ui,.05),'toolbar-foreground':ui,'toolbar-active-foreground':foreground,'toolbar-active-background':alpha(foreground,.2),'toolbar-icon-hover':alpha(foreground,.1),'toolbar-control-background':alpha(ui,.1),'toolbar-divider':alpha(ui,.1),
  'tab-surface':blend(background,ui,.1),'tab-hover':blend(background,ui,.2),'tab-online':blend(background,foreground,.2),'tab-foreground':ui,'tab-active-foreground':foreground,
  'connection-accent':primary,'connection-accent-foreground':'#ffffff','connection-icon-background':'#004d75',
  'yubikey-prompt':light?'#365d12':'#a8d85f',
  'scrollbar-thumb':alpha(ui,.25),'scrollbar-thumb-hover':alpha(ui,.44),selection:primary,'selection-foreground':'#ffffff',
  'sftp-background':workspace,'sftp-surface':fileSurface,'sftp-foreground':formText,'sftp-muted-foreground':subtle,'sftp-hover':fileHover,'sftp-border':light?'#d5dde0':dark?'#32364a':alpha(ui,.25),'sftp-folder':light?'#167da7':'#70cbed',
  'sftp-selection':primary,'sftp-selection-foreground':'#ffffff','sftp-font-family':'var(--font-ui)',
 }
}
