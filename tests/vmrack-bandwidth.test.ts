import {expect,it} from 'vitest'
import {trafficBandwidth,trafficLabel,trafficRange} from '../src/shared/vmrackBandwidth'
import type {VpsLine} from '../src/shared/vmrackPurchase'
const line:VpsLine={id:'1',min:5,max:1000,minTraffic:1,maxTraffic:300,unit:'2',disabled:false,steps:[{traffic:1000,bandwidth:500},{traffic:300000,bandwidth:1200}]}
it('converts advertised TB limits into the GB input and keeps tier boundaries inclusive',()=>{
  expect(trafficRange(line)).toEqual({factor:1000,min:1000,max:300000,available:true})
  expect(trafficLabel(300000)).toBe('300 TB')
  expect(trafficLabel(999)).toBe('999 GB')
  expect(trafficBandwidth(line,1000)).toBe(500)
  expect(trafficBandwidth(line,2000)).toBe(1000)
  for(const gb of [0,1001,301000,NaN])expect(trafficBandwidth(line,gb)).toBeUndefined()
})
it('honors the final configured tier, absent tiers and fixed-only products',()=>{
  expect(trafficRange({...line,steps:[{traffic:2950,bandwidth:100}]}).max).toBe(2000)
  expect(trafficBandwidth({...line,steps:[]},300000)).toBe(1000)
  expect(trafficRange({...line,maxTraffic:0}).available).toBe(false)
  const gb={...line,unit:'1',minTraffic:0,maxTraffic:1001}
  expect(trafficRange(gb).min).toBe(1)
  expect(trafficBandwidth(gb,1001)).toBe(1000)
})

it('uses the final storefront bandwidth tier up to the product traffic maximum',()=>{
  const route={...line,storefrontTraffic:true,unit:'1',minTraffic:1000,maxTraffic:300000,steps:[{traffic:3900,bandwidth:500},{traffic:4000,bandwidth:1000}]}
  expect(trafficRange(route).max).toBe(300000)
  for(const [gb,mbps] of [[1000,500],[3500,500],[4000,1000],[300000,1000]])expect(trafficBandwidth(route,gb)).toBe(mbps)
  expect(trafficBandwidth(route,300001)).toBeUndefined()
  expect(trafficRange({...route,steps:[]}).available).toBe(false)
})
