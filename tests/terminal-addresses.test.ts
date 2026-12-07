import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IBuffer, Terminal } from '@xterm/xterm'
import { findTerminalAddresses, isIPv6Address } from '../src/shared/terminalAddresses'
import { createTerminalAddressHighlighter, visibleAddressRuns } from '../src/renderer/src/terminalAddressHighlighter'

const matches=(text:string)=>findTerminalAddresses(text).map(range=>({value:text.slice(range.start,range.end),kind:range.kind}))
describe('terminal network-address matching',()=>{
 it('finds login, CIDR and endpoint IPv4 without including ports or masks',()=>{
  expect(matches('Last login from 203.0.113.18; inet 198.51.100.7/24; endpoint 127.0.0.1:22.')).toEqual([
   {value:'203.0.113.18',kind:'ipv4'},{value:'198.51.100.7',kind:'ipv4'},{value:'127.0.0.1',kind:'ipv4'}
  ])
 })
 it.each(['::','::1','2001:db8::1','2001:db8:0:0:0:0:2:1','fe80::200:5eff:fe00:5342%en0','::ffff:198.51.100.7'])('accepts IPv6 %s',value=>{
  expect(isIPv6Address(value)).toBe(true);expect(matches(`[${value}]/64`)).toEqual([{value,kind:'ipv6'}])
 })
 it.each(['1:2:3:4:5:6:7','1:2:3:4:5:6:7:8:9','2001:::1','1::2::3','::ffff:999.1.1.1','fe80::1%','fe80::1%bad/zone'])('rejects invalid IPv6 %s',value=>expect(isIPv6Address(value)).toBe(false))
 it('rejects invalid octets, embedded identifiers and ordinary version formats',()=>{
  expect(matches('256.0.0.1 198.051.100.7 24.04.5 6.8.0-147 v1.2.3.4 1.2.3.4.5 file198.51.100.7 198.51.100.7ms')).toEqual([])
 })
 it('handles terminal punctuation, IPv6 mapped IPv4 once, and MAC addresses',()=>{
  expect(matches('IPv6 [::ffff:198.51.100.7]:22, loop ::1. ether 00:00:5e:00:53:42')).toEqual([
   {value:'::ffff:198.51.100.7',kind:'ipv6'},{value:'::1',kind:'ipv6'},{value:'00:00:5e:00:53:42',kind:'mac'}
  ])
  expect(matches('The host is 198.51.100.7.')).toEqual([{value:'198.51.100.7',kind:'ipv4'}])
 })
})

interface FixtureLine { text:string; wrapped?:boolean; colored?:number[]; inverse?:number[]; invisible?:number[] }
function fixture(lines:FixtureLine[],cols:number,viewportY=0){
 const read=vi.fn((index:number)=>{
  const line=lines[index];if(!line)return undefined
  return{isWrapped:line.wrapped||false,length:cols,getCell(x:number){return{getWidth:()=>1,getChars:()=>line.text[x]||'',isFgDefault:()=>!line.colored?.includes(x),isInverse:()=>Number(line.inverse?.includes(x)||false),isInvisible:()=>Number(line.invisible?.includes(x)||false)}}}
 })
 return{buffer:{type:'normal',viewportY,length:lines.length,baseY:0,cursorY:0,getNullCell:()=>({}),getLine:read} as unknown as IBuffer,read}
}
describe('parsed terminal viewport highlighting',()=>{
 it('combines a wrapped address and only returns visible cells',()=>{
  const {buffer}=fixture([{text:'IP 198.51.'},{text:'100.7/24',wrapped:true}],10)
  expect(visibleAddressRuns(buffer,10,2)).toEqual([{line:0,x:3,width:7},{line:1,x:0,width:5}])
  const scrolled={...buffer,viewportY:1} as IBuffer
  expect(visibleAddressRuns(scrolled,10,1)).toEqual([{line:1,x:0,width:5}])
 })
 it('does not combine separately printed lines into an address',()=>{
  const {buffer}=fixture([{text:'IP 198.51.'},{text:'100.7/24'}],10)
  expect(visibleAddressRuns(buffer,10,2)).toEqual([])
 })
 it('preserves explicit ANSI foreground, inverse and invisible cells',()=>{
  const {buffer}=fixture([{text:'198.51.100.7',colored:[0,1,2],inverse:[4],invisible:[6]}],20)
  expect(visibleAddressRuns(buffer,20,1)).toEqual([{line:0,x:3,width:1},{line:0,x:5,width:1},{line:0,x:7,width:5}])
 })
 it('maps addresses after wide and combined glyphs to terminal cells',()=>{
  const source=fixture([{text:''}],20).buffer
  const data=[{chars:'中',width:2},{chars:'',width:0},{chars:'é',width:1},{chars:' ',width:1},...'198.51.100.7'.split('').map(chars=>({chars,width:1}))]
  source.getLine=()=>({isWrapped:false,length:20,getCell(x:number){const cell=data[x]||{chars:'',width:1};return{getWidth:()=>cell.width,getChars:()=>cell.chars,isFgDefault:()=>true,isInverse:()=>0,isInvisible:()=>0}}}) as any
  expect(visibleAddressRuns(source,20,1)).toEqual([{line:0,x:4,width:12}])
 })
 it('skips alternate screens and scans only viewport context, not all history',()=>{
  const {buffer,read}=fixture(Array.from({length:10000},()=>({text:'198.51.100.7'})),80,9000)
  expect(visibleAddressRuns(buffer,80,24)).toHaveLength(24);expect(read.mock.calls.length).toBeLessThan(40)
  expect(visibleAddressRuns({...buffer,type:'alternate'} as IBuffer,80,24)).toEqual([])
 })
})

afterEach(()=>vi.unstubAllGlobals())
it('coalesces updates, recolors, pauses and releases only its own decorations',()=>{
 const frames=new Map<number,FrameRequestCallback>();let nextFrame=0
 vi.stubGlobal('requestAnimationFrame',(cb:FrameRequestCallback)=>{frames.set(++nextFrame,cb);return nextFrame})
 vi.stubGlobal('cancelAnimationFrame',(id:number)=>frames.delete(id))
 const flush=()=>{const callbacks=[...frames.values()];frames.clear();callbacks.forEach(cb=>cb(0))}
 const handlers=new Map<string,Set<()=>void>>()
 const listen=(type:string)=>(cb:()=>void)=>{const set=handlers.get(type)||new Set();handlers.set(type,set);set.add(cb);return{dispose:()=>set.delete(cb)}}
 const {buffer}=fixture([{text:'198.51.100.7'}],20)
 const markers:any[]=[],decorations:any[]=[]
 const term={cols:20,rows:1,buffer:{active:buffer,onBufferChange:listen('buffer')},onWriteParsed:listen('write'),onResize:listen('resize'),onScroll:listen('scroll'),registerMarker(offset:number){const marker={line:offset,isDisposed:false,dispose(){this.isDisposed=true}};markers.push(marker);return marker},registerDecoration(options:any){const decoration={options,isDisposed:false,dispose(){this.isDisposed=true},onRender:()=>({dispose:vi.fn()})};decorations.push(decoration);return decoration}} as unknown as Terminal
 const highlighter=createTerminalAddressHighlighter(term,'#d648a5')
 highlighter.refresh();handlers.get('write')!.forEach(cb=>cb());expect(frames.size).toBe(1);flush()
 expect(decorations).toHaveLength(1);expect(decorations[0].options).toMatchObject({x:0,width:12,foregroundColor:'#d648a5',layer:'bottom'})
 highlighter.refresh();flush();expect(decorations).toHaveLength(1)
 highlighter.setColor('#a82580');flush();expect(decorations[0].isDisposed).toBe(true);expect(decorations[1].options.foregroundColor).toBe('#a82580')
 highlighter.setActive(false);handlers.get('write')!.forEach(cb=>cb());expect(frames.size).toBe(0);expect(decorations[1].isDisposed).toBe(true)
 highlighter.setActive(true);flush();expect(decorations).toHaveLength(3)
 highlighter.dispose();expect(markers.every(marker=>marker.isDisposed)).toBe(true);expect([...handlers.values()].every(set=>set.size===0)).toBe(true)
 highlighter.refresh();expect(frames.size).toBe(0)
})
