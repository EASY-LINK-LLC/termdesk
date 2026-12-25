import type { IBuffer, Terminal } from '@xterm/xterm'
import type { ComputedRef, InjectionKey } from 'vue'

// A background session retains its tools. Only presentation follows tab visibility.
export const terminalPaneVisible:InjectionKey<ComputedRef<boolean>>=Symbol('terminalPaneVisible')

// Read the rendered prompt, so ANSI, cursor edits and backspaces have already
// been handled by xterm. Never retain the path, command line or its arguments.
function renderedLine(buffer:IBuffer, previous=false) {
  let index=buffer.baseY+buffer.cursorY-(previous?1:0)
  let row=buffer.getLine(index)
  if(!row)return ''
  let line=row.translateToString(previous,0,previous?undefined:buffer.cursorX)
  while(row.isWrapped && index>0 && line.length<1024){
    row=buffer.getLine(--index)
    if(!row)return ''
    line=row.translateToString(false)+line
  }
  return line
}

function promptIdentity(text:string){
  const prompt=text.trimEnd()
  const marker=prompt.at(-1)
  if(!marker || !'#$%>❯➜'.includes(marker) || /\d%$/.test(prompt))return
  // Ubuntu user@host:cwd$ and [user@host cwd]# on EL. Ignore the cwd,
  // virtual environment, clock, command number and Git branch.
  const identity=/(?:^|[\s[(])([\w.-]+@[\w.-]+)(?=[:\s\]#$%>]|$)/.exec(prompt)?.[1]
  return (identity??'')+marker
}

export function observeTerminalContext(term:Terminal, check:()=>void){
  let identity:string|undefined
  let promptLength=0
  let awaitingShell=false
  function reset(){
    identity=undefined
    promptLength=0
    awaitingShell=false
  }
  // Only inspect the first echoed line following a known prompt. This hook
  // receives remote screen updates, never keystrokes or paste events.
  term.onLineFeed(()=>{
    if(!promptLength || term.buffer.active.type!=='normal')return
    const offset=promptLength
    promptLength=0
    const line=renderedLine(term.buffer.active,true)
    if(line.length<=offset || promptIdentity(line.slice(0,offset))!==identity)return
    const echo=line.slice(offset,offset+160).trimStart()
    // SSH can wait for authentication for a long time before a new prompt.
    if(/^(?:(?:command|exec)\s+)?(?:\/\S+\/)?(?:ssh|mosh|telnet|rlogin)\s+(?!-[GVQ](?:\s|$))\S/.test(echo)){
      // Also verify when the prompt returns, e.g. cancelled SSH authentication.
      awaitingShell=true
      check()
      return
    }
    // A shell can use exactly the same prompt before and after switching.
    if(/^(?:exit|logout|su)(?:\s|$)|^sudo\s+-(?:i|s)(?:\s|$)/.test(echo) &&
       !/\s(?:-c|--command)(?:\s|=)/.test(echo))awaitingShell=true
  })
  function prompt(){
    if(term.buffer.active.type!=='normal')return
    const line=renderedLine(term.buffer.active)
    const next=promptIdentity(line)
    if(!next)return
    const first=identity===undefined
    const changed=awaitingShell || (!first && next!==identity)
    awaitingShell=false
    identity=next
    promptLength=line.length
    if(changed)check()
    return first
  }
  return {reset,prompt}
}
