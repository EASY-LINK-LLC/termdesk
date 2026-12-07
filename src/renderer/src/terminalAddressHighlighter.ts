import type { Terminal, IBuffer, IMarker, IDecoration, IDisposable } from '@xterm/xterm'
import { findTerminalAddresses } from '../../shared/terminalAddresses'

interface Run { line:number; x:number; width:number }
interface CellPosition { line:number; x:number; eligible:boolean }
interface Highlight { marker:IMarker; decoration:IDecoration; rendered:IDisposable; x:number; width:number }
const MAX_ADDRESS_LENGTH=128,MAX_DECORATIONS=2048

/** Scan the viewport plus just enough wrapped context for an address crossing its edges. */
export function visibleAddressRuns(buffer:IBuffer,cols:number,rows:number):Run[] {
 if(buffer.type!=='normal'||cols<1||rows<1)return[]
 const first=buffer.viewportY,last=Math.min(buffer.length,first+rows),context=Math.ceil(MAX_ADDRESS_LENGTH/cols)+1
 const start=Math.max(0,first-context),end=Math.min(buffer.length,last+context)
 let text=''
 const positions:(CellPosition|undefined)[]=[],cell=buffer.getNullCell()
 for(let lineIndex=start;lineIndex<end;lineIndex++){
  const line=buffer.getLine(lineIndex);if(!line)break
  if(lineIndex>start&&!line.isWrapped){text+='\n';positions.push(undefined)}
  for(let x=0;x<Math.min(cols,line.length);x++){
   const current=line.getCell(x,cell);if(!current||current.getWidth()===0)continue
   const chars=current.getChars()||' ',position={line:lineIndex,x,eligible:current.isFgDefault()&&!current.isInverse()&&!current.isInvisible()}
   text+=chars;for(let offset=0;offset<chars.length;offset++)positions.push(position)
  }
 }
 const runs:Run[]=[]
 for(const range of findTerminalAddresses(text)){
  let run:Run|undefined
  for(let offset=range.start;offset<range.end;offset++){
   const position=positions[offset]
   if(!position?.eligible||position.line<first||position.line>=last){run=undefined;continue}
   if(run&&run.line===position.line&&run.x+run.width===position.x)run.width++
   else{run={line:position.line,x:position.x,width:1};runs.push(run)}
  }
  if(runs.length>=MAX_DECORATIONS)return runs.slice(0,MAX_DECORATIONS)
 }
 return runs
}

export function createTerminalAddressHighlighter(term:Terminal,initialColor:string,initialActive=true){
 let color=initialColor,active=initialActive,disposed=false,frame:number|undefined
 let highlights:Highlight[]=[]
 const clear=()=>{for(const item of highlights){item.rendered.dispose();item.decoration.dispose();item.marker.dispose()}highlights=[]}
 const scan=()=>{
  frame=undefined
  if(disposed||!active||term.buffer.active.type!=='normal'){clear();return}
  const runs=visibleAddressRuns(term.buffer.active,term.cols,term.rows)
  const previous=new Map(highlights.filter(item=>!item.marker.isDisposed&&!item.decoration.isDisposed).map(item=>[`${item.marker.line}:${item.x}:${item.width}`,item]))
  const next:Highlight[]=[]
  for(const run of runs){
   const key=`${run.line}:${run.x}:${run.width}`,existing=previous.get(key)
   if(existing){previous.delete(key);next.push(existing);continue}
   const marker=term.registerMarker(run.line-term.buffer.active.baseY-term.buffer.active.cursorY)
   if(!marker)continue
   const decoration=term.registerDecoration({marker,x:run.x,width:run.width,foregroundColor:color,layer:'bottom'})
   if(!decoration){marker.dispose();continue}
   const rendered=decoration.onRender(element=>{element.classList.add('terminal-address-highlight');element.style.pointerEvents='none';element.setAttribute('aria-hidden','true')})
   next.push({marker,decoration,rendered,x:run.x,width:run.width})
  }
  const retained=new Set(next)
  for(const item of highlights)if(!retained.has(item)){item.rendered.dispose();item.decoration.dispose();item.marker.dispose()}
  highlights=next
 }
 const refresh=()=>{if(!disposed&&active&&frame===undefined)frame=requestAnimationFrame(scan)}
 const listeners=[term.onWriteParsed(refresh),term.onResize(refresh),term.onScroll(refresh),term.buffer.onBufferChange(()=>{clear();refresh()})]
 refresh()
 return{
  refresh,
  setColor(value:string){if(value===color)return;color=value;clear();refresh()},
  setActive(value:boolean){if(active===value)return;active=value;if(!active){if(frame!==undefined){cancelAnimationFrame(frame);frame=undefined}clear()}else refresh()},
  dispose(){if(disposed)return;disposed=true;if(frame!==undefined)cancelAnimationFrame(frame);for(const listener of listeners)listener.dispose();clear()}
 }
}
