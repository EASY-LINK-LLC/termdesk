import { describe, expect, it } from 'vitest'
import { appendSample, measurements, type Snapshot } from '../src/shared/machinePerformance'

function sample(time:number):Snapshot {
  return {
    cpu:{cores:4,total:time*400,idle:time*300},
    memory:{used:30,total:80}, disks:[],
    network:{time,defaultName:'eth0',interfaces:[
      {name:'eth0',index:1,rx:String(9007199254740993n+BigInt(time*360)),tx:String(time*10)},
      {name:'eth1',index:2,rx:String(time*100),tx:String(time*20)},
    ]},
  }
}

describe('SSH performance history', () => {
  it('uses actual intervals and keeps the first reading distinct from zero', () => {
    const samples=[sample(1),sample(4)]
    const [initial,live]=measurements(samples,'eth0')
    expect(initial).toMatchObject({cpu:undefined,memory:37.5,received:undefined,sent:undefined})
    expect(live).toMatchObject({cpu:25,received:360,sent:10})
    expect(measurements(samples,'eth1')[1]).toMatchObject({received:100,sent:20})
  })
  it('breaks the graph on counter reset, interface replacement or missing samples', () => {
    const samples=[sample(1),sample(3),sample(5),sample(7),sample(9)]
    samples[1].network.interfaces[0].index=3
    samples[1].cpu.total=0
    samples[3].network.interfaces=[]
    const points=measurements(samples,'eth0')
    expect(points[1].cpu).toBeUndefined()
    expect(points.every(p=>p.sent===undefined)).toBe(true)
    const reset=sample(3)
    reset.network.interfaces[0].tx='0'
    expect(measurements([sample(1),reset],'eth0')[1].received).toBeUndefined()
  })
  it('keeps one baseline outside the last minute and resets after reboot', () => {
    let samples:Snapshot[]=[]
    for(let t=0;t<=120;t+=2)samples=appendSample(samples,sample(t))
    expect(samples).toHaveLength(32)
    expect(measurements(samples,'eth0')[0]).toMatchObject({time:60,cpu:25,sent:10})
    expect(appendSample(samples,sample(0))).toEqual([sample(0)])
  })
})
