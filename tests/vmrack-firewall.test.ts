import {describe,expect,it,vi} from 'vitest'
import {createHash} from 'node:crypto'
import {firewallBindings,firewallCommand,firewallDetail,listResources} from '../src/main/vmrackResources'
import type {VmrackKeys} from '../src/shared/vmrack'
import {ruleErrors} from '../src/shared/vmrackFirewall'

const keys:VmrackKeys={region:'la',accessKey:'FIXTURE',secretKey:'fixture-key'}
const signal=new AbortController().signal
const group='2013000000000000005'
const base='https://openapi-la.vmrack.net/v1/cloud/security-groups/'+group
const rule={direction:'2',protocol:'2',cidr:'192.0.2.0/24',port_range:'80-443',description:'web'} as const

describe('VMRack firewall details',()=>{
  it('keeps full IDs, projects public fields and does not invent binding dates',async()=>{
    const send=vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('{"security_group":{"id":'+group+',"name":"web","secret":"private","created_at":123}}'))
      .mockResolvedValueOnce(Response.json({code:12156200,data:{list:[
        {resource_id:'41',resource_name:'web',resource_type:1,token:'private'},
        {resource_id:'42',created_at:123,region_name:'Los Angeles'}],total:'2'}}))
    expect(await firewallDetail(keys,group,signal,send)).toEqual({id:group,values:{name:'web',created_at:'123',description:''}})
    expect(await firewallBindings(keys,group,signal,send)).toEqual([
      {id:'41',values:{resource_name:'web',resource_type:'1',region_name:'',linked_at:''}},
      {id:'42',values:{resource_name:'',resource_type:'',region_name:'Los Angeles',linked_at:'123'}}])
    expect(send.mock.calls.map(([url])=>String(url))).toEqual([base,base+'/bindings?order=desc&sort=created_at'])
  })
  it('paginates both directions and checks group membership',async()=>{
    const send=vi.fn<typeof fetch>().mockImplementation(async url=>{
      const offset=new URL(String(url)).searchParams.get('offset')
      return Response.json({list:[{...rule,id:offset==='0'?21:22,security_group_id:group,direction:offset==='0'?1:2}],total:'2'})
    })
    const rows=await listResources(keys,'firewall',group,signal,send)
    expect(rows.map(row=>row.values.direction)).toEqual(['1','2'])
    send.mockResolvedValueOnce(Response.json({list:[{id:'51',security_group_id:'300'}]}))
    await expect(listResources(keys,'firewall',group,signal,send)).rejects.toThrow('不匹配')
    send.mockResolvedValueOnce(Response.json({security_group:{id:'52'}}))
    await expect(firewallDetail(keys,group,signal,send)).rejects.toThrow('不匹配')
    send.mockResolvedValueOnce(Response.json({total:'2',list:[]}))
    await expect(firewallBindings(keys,group,signal,send)).rejects.toThrow('不完整')
  })
  it('signs scoped create, update, delete and unbind without forwarding unexpected fields',async()=>{
    const send=vi.fn<typeof fetch>().mockImplementation(async()=>new Response(null,{status:204}))
    for(const command of [{type:'create',rule:{...rule,action:4,extra:'private'}},{type:'update',rule,id:'51'},
      {type:'delete',id:'51'},{type:'unbind',id:'41',resourceType:'1'}])await firewallCommand(keys,group,command,signal,send)
    expect(send.mock.calls.map(([url,init])=>[init?.method,String(url)])).toEqual([
      ['POST',base+'/rules'],['PUT',base+'/rules/51'],['DELETE',base+'/rules/51'],['DELETE',base+'/bindings/41?resource_type=1']])
    for(const [,init] of send.mock.calls){
      if(init?.method==='DELETE')expect(init.body).toBeUndefined()
      else expect(JSON.parse(String(init?.body))).toEqual({...rule,direction:2,protocol:2,action:1})
      expect(init?.headers).toMatchObject({'x-vm-content-sha256':createHash('sha256').update(String(init?.body??'')).digest('hex')})
    }
  })
  it('blocks invalid commands before network access and propagates provider rejections',async()=>{
    const send=vi.fn<typeof fetch>()
    for(const invalid of [{protocol:'8'},{direction:'0'},{description:'a'.repeat(21)},{port_range:'0'},{port_range:'65536'},{port_range:'80-22'},{cidr:'0.0.0.0/33'},{cidr:'2001:db8::/129'},{cidr:'192.0.2.1'},{cidr:'invalid/0'}])
      await expect(firewallCommand(keys,group,{type:'create',rule:{...rule,...invalid}},signal,send)).rejects.toThrow()
    for(const command of [{type:'delete',id:'../other'},{type:'unbind',id:'32',resourceType:'2'},{type:'update',rule},{type:'unknown'}])
      await expect(firewallCommand(keys,group,command,signal,send)).rejects.toThrow()
    await expect(firewallBindings(keys,'../',signal,send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
    expect(ruleErrors({...rule,direction:'1',protocol:'1',port_range:'-1/-1',cidr:'::/0'})).toEqual({})
    send.mockResolvedValueOnce(Response.json({code:400,message:'拒绝解绑'}))
    await expect(firewallCommand(keys,group,{type:'unbind',id:'41',resourceType:'1'},signal,send)).rejects.toThrow('拒绝解绑')
  })
})
