export interface TerminalAddress { start:number; end:number; kind:'ipv4'|'ipv6'|'mac' }
export const isIPv4Address = (value:string) => /^(?:\d{1,3}\.){3}\d{1,3}$/.test(value) && value.split('.').every(part => Number(part) <= 255 && (part.length === 1 || part[0] !== '0'))

export function isIPv6Address(value:string):boolean {
 if(value.length > 128)return false
 const zone=value.indexOf('%')
 if(zone >= 0){if(!/^[A-Za-z0-9_.~-]{1,64}$/.test(value.slice(zone+1)))return false;value=value.slice(0,zone)}
 if(!value.includes(':') || /[^0-9a-f:.]/i.test(value))return false
 if(value.includes('.')){
  const tail=value.slice(value.lastIndexOf(':')+1)
  if(!isIPv4Address(tail))return false
  value=value.slice(0,value.length-tail.length)+'ffff:ffff'
 }
 const compressed=value.includes('::')
 if(compressed && value.indexOf('::') !== value.lastIndexOf('::'))return false
 const halves=compressed?value.split('::'):[value]
 const groups=halves.flatMap(half=>half?half.split(':'):[])
 return groups.every(part=>/^[0-9a-f]{1,4}$/i.test(part)) && (compressed?groups.length<8:groups.length===8)
}

/** Offsets are UTF-16 offsets in the final parsed terminal line, never SSH byte offsets. */
export function findTerminalAddresses(text:string):TerminalAddress[] {
 const result:TerminalAddress[]=[]
 const boundary=(start:number,end:number)=>!/[A-Za-z0-9_.%]/.test(text[start-1]||'')&&!/[A-Za-z0-9_%]/.test(text[end]||'')&&!(text[end]==='.'&&/[A-Za-z0-9_.]/.test(text[end+1]||''))
 const overlaps=(ranges:TerminalAddress[],start:number,end:number)=>{let low=0,high=ranges.length;while(low<high){const middle=(low+high)>>>1;if(ranges[middle].start<end)low=middle+1;else high=middle}return low>0&&ranges[low-1].end>start}
 for(const match of text.matchAll(/[0-9a-f:.]+(?:%[A-Za-z0-9_.~-]+)?/gi)){
  let value=match[0],start=match.index!
  // A sentence's final period is punctuation, not an IPv6 component.
  if(value.endsWith('.')&&value.includes(':'))value=value.slice(0,-1)
  if(boundary(start,start+value.length)&&isIPv6Address(value))result.push({start,end:start+value.length,kind:'ipv6'})
 }
 const ipv6=result.slice()
 for(const match of text.matchAll(/(?:\d{1,3}\.){3}\d{1,3}/g)){
  const start=match.index!,end=start+match[0].length
  if(boundary(start,end)&&isIPv4Address(match[0])&&!overlaps(ipv6,start,end))result.push({start,end,kind:'ipv4'})
 }
 const ips=result.slice().sort((a,b)=>a.start-b.start)
 for(const match of text.matchAll(/(?:[0-9a-f]{2}:){5}[0-9a-f]{2}/gi)){
  const start=match.index!,end=start+match[0].length
  if(boundary(start,end)&&text[start-1]!==':'&&text[end]!==':'&&!overlaps(ips,start,end))result.push({start,end,kind:'mac'})
 }
 return result.sort((a,b)=>a.start-b.start)
}
