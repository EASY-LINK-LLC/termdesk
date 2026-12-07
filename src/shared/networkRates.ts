import type { NetworkSample } from './operations'
type Point = {time:number;tx:bigint;rx:bigint}
export class NetworkRates {
  private first?:Point
  private last?:Point
  private peak=[0,0]
  private index=-1
  update(sample:NetworkSample,name:string) {
    const nic=sample.interfaces.find(item=>item.name===name)
    if(!nic)throw new Error('网卡已移除')
    const point={time:sample.time,tx:BigInt(nic.tx),rx:BigInt(nic.rx)}
    const previous=this.last
    this.last=point
    if(!this.first||!previous||nic.index!==this.index||point.time<=previous.time||point.tx<previous.tx||point.rx<previous.rx){
      this.index=nic.index;this.first=point;this.peak=[0,0]
      return {elapsed:0,rows:[]}
    }
    const first=this.first,elapsed=point.time-first.time
    const rows=(['tx','rx'] as const).map((key,i)=>{
      const live=Number(point[key]-previous[key])*8/(point.time-previous.time)
      const average=Number(point[key]-first[key])*8/elapsed
      this.peak[i]=Math.max(this.peak[i],live)
      return {live,average,peak:this.peak[i]}
    })
    return {elapsed,rows}
  }
}
export function formatRate(bits:number){
  const divisor=bits>=1e9?1e9:bits>=1e6?1e6:1000
  return (bits/divisor).toFixed(2)+' '+(divisor===1e9?'Gb/s':divisor===1e6?'Mb/s':'Kb/s')
}
