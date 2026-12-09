import type {VpsLine} from './vmrackPurchase'

// The configurator displays decimal GB. The API expresses range endpoints in
// traffic_unit, but always expresses the upper bound of a traffic step in GB.
export function trafficRange(line:VpsLine){
  const factor=line.unit==='2'?1000:1
  const min=Math.max(1,line.minTraffic)*factor
  const ceiling=line.storefrontTraffic?Infinity:line.steps.at(-1)?.traffic??Infinity
  const max=Math.floor(Math.min(line.maxTraffic*factor,ceiling)/factor)*factor
  return {factor,min,max,available:(!line.storefrontTraffic||(['1','2'].includes(line.unit)&&line.steps.length>0))&&Number.isSafeInteger(min)&&Number.isSafeInteger(max)&&max>=min}
}
export function trafficBandwidth(line:VpsLine,gb:number){
  const {factor,min,max,available}=trafficRange(line)
  if(!available||!Number.isSafeInteger(gb)||gb<min||gb>max||gb%factor)return undefined
  const tier=line.steps.find(step=>gb<=step.traffic)??(line.storefrontTraffic?line.steps.at(-1):undefined)
  const limit=tier?Math.min(tier.bandwidth,line.max||Infinity):line.max
  return Number.isSafeInteger(limit)&&limit>=Math.max(1,line.min)?limit:undefined
}
export function trafficLabel(gb:number){return gb>=1000&&gb%1000===0?(gb/1000)+' TB':gb+' GB'}
