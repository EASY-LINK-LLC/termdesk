import {describe,expect,it,vi} from 'vitest'
import {reinstallServer,serverCommand,serverDetail,serverRows,serverWebUrl} from '../src/main/vmrackDetail'
import {normalizeServer} from '../src/main/vmrack'
import type {VmrackKeys} from '../src/shared/vmrack'

const keys:VmrackKeys={accessKey:'test',secretKey:'fixture',region:'la'}
const signal=new AbortController().signal,id='2013000000000000012'
const base='https://openapi-la.vmrack.net/v1/cloud/servers/'+id
describe('VMRack server detail',()=>{
  it('keeps the provider ID separate from the import UUID, deduplicates addresses and projects safe fields',async()=>{
    const row={id,auto_renew:false,name:'demo',image_id:'test-image',status:1,password:'never-forward',
      disks:[{id:'300',size_gb:100,disk_type:1,password:'never-forward'}],
      public_ips:['192.0.2.2','bad','192.0.2.3'],private_ips:['10.0.0.4'],
      network:{public_ips:[{address:'192.0.2.3',is_main:true,status:2,token:'never-forward'}],
        traffic:{quota:0,used:'1073741824',unit:1}}}
    const send=vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({server:row}).replace('"'+id+'"',id)))
    const d=await serverDetail(keys,id,signal,send)
    expect(String(send.mock.calls[0][0])).toBe(base)
    expect(d).toMatchObject({id:normalizeServer(row).id,serverId:id,autoRenew:false,address:'192.0.2.3',systemDisk:'100',traffic:{quota:'0',usedGB:'1'}})
    expect(d.additionalAddresses).toEqual(['192.0.2.2'])
    expect(d.ips.map(ip=>[ip.address,ip.main,ip.private])).toEqual([['192.0.2.3',true,false],['192.0.2.2',false,false],['10.0.0.4',false,true]])
    expect(JSON.stringify(d)).not.toContain('never-forward')
  })
  it('rejects mismatched instances, arbitrary paths and malformed commands',async()=>{
    const send=vi.fn<typeof fetch>().mockResolvedValue(Response.json({server:{id:'12'}}))
    await expect(serverDetail(keys,'../other',signal,send)).rejects.toThrow()
    await expect(serverRows(keys,id,'__proto__',signal,send)).rejects.toThrow()
    for(const cmd of [{type:'bind',key:'../'},{type:'rename',name:'bad name'},{type:'renew',enabled:'true'},{type:'delete'}])
      await expect(serverCommand(keys,id,cmd,signal,send)).rejects.toThrow()
    expect(send).not.toHaveBeenCalled()
    await expect(serverDetail(keys,id,signal,send)).rejects.toThrow('不匹配')
    expect(()=>serverWebUrl(id,'https://example.org')).toThrow()
    expect(()=>serverWebUrl(id,'graphs')).toThrow()
    expect(()=>serverWebUrl('1?url=','overview')).toThrow()
  })
  it('reads only attached disks and backups of the requested instance',async()=>{
    const send=vi.fn<typeof fetch>().mockImplementation(async()=>Response.json({list:[
      {id:'1',server_id:id,instance:{id},auto_renew:false,disk:{name:'system'}},
      {id:'2',server_id:'33',instance:{id:'33'}}
    ]}))
    for(const kind of ['disk','backup']){
      const rows=await serverRows(keys,id,kind,signal,send)
      expect(rows.map(r=>r.id)).toEqual(['1'])
      expect(rows[0].values).toMatchObject({auto_renew:'false',disk_name:'system'})
    }
    expect(String(send.mock.calls[0][0])).toContain('server_id='+id)
    expect(String(send.mock.calls[1][0])).toContain('instance_id='+id)
  })
  it('does not expose key material and validates unpaginated binding totals',async()=>{
    const send=vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({list:[{id:'23',fingerprint:'fp',private_key:'never-forward'}]}))
      .mockResolvedValueOnce(Response.json({list:[],total:10}))
    const rows=await serverRows(keys,id,'ssh',signal,send)
    expect(rows[0].values.fingerprint).toBe('fp')
    expect(JSON.stringify(rows)).not.toContain('never-forward')
    await expect(serverRows(keys,id,'firewall',signal,send)).rejects.toThrow('不完整')
  })
  it.each([
    [{type:'rename',name:'新名称'},'/name','PUT',{name:'新名称'}],
    [{type:'renew',enabled:false},'/auto-renew','PUT',{auto_renew:false}],
    [{type:'start'},'/action','POST',{action:1}],
    [{type:'stop'},'/action','POST',{action:2}],
    [{type:'reboot'},'/action','POST',{action:3}],
    [{type:'firewall',group:'15'},'/security-group','PUT',{security_group_id:'15'}],
    [{type:'bind',key:'22'},'/key-pairs','POST',{key_pair_id:'22'}]
  ])('scopes command %j to the selected server',async(cmd,path,method,body)=>{
    const send=vi.fn<typeof fetch>().mockResolvedValue(Response.json({code:12156200}))
    await serverCommand(keys,id,cmd,signal,send)
    expect(String(send.mock.calls[0][0])).toBe(base+path)
    expect(send.mock.calls[0][1]).toMatchObject({method,body:JSON.stringify(body)})
  })
})

describe('VMRack reinstall',()=>{
  const secret='ExampleTest42',imageId='2013000000000000088'
  const input={imageId,mode:'password',password:secret}
  const approve=async()=>true,check=()=>{},getSignal=()=>signal
  function fixture(write:()=>Response=()=>Response.json({code:12156200})){
    return vi.fn<typeof fetch>(async url=>{
      const path=new URL(String(url)).pathname
      if(path.endsWith('/images'))return Response.json({list:[{id:imageId,name:'Debian 13'}]})
      if(path.endsWith('/key-pairs'))return Response.json({list:[{id:'82',name:'deploy'}]})
      if(path.endsWith('/reinstall'))return write()
      if(String(url)===base)return Response.json({server:{id,name:'demo'}})
      throw Error('Unexpected call')
    })
  }
  it('sends credentials only on explicit approval to the correct VPS and does not expose passwords in confirmation',async()=>{
    const send=fixture(),confirm=vi.fn(approve)
    expect(await reinstallServer(keys,id,input,confirm,check,getSignal,send)).toBe(true)
    expect(JSON.stringify(confirm.mock.calls)).not.toContain(secret)
    expect(send.mock.calls.filter(([,init])=>init?.body)).toHaveLength(1)
    const [url,init]=send.mock.calls.at(-1)!
    expect(String(url)).toBe(base+'/reinstall')
    expect(init?.method).toBe('POST')
    expect(JSON.parse(String(init?.body))).toEqual({image_id:imageId,password:{type:1,user:'root',password:secret}})
  })
  it('accepts only a current account key, with no password attached',async()=>{
    const send=fixture(()=>new Response(null,{status:204})),key={imageId,mode:'key',keyId:'82'}
    await expect(reinstallServer(keys,id,{...key,keyId:'83'},approve,check,getSignal,send)).rejects.toThrow('密钥')
    expect(await reinstallServer(keys,id,key,approve,check,getSignal,send)).toBe(true)
    expect(JSON.parse(String(send.mock.calls.at(-1)?.[1]?.body))).toEqual({image_id:imageId,password:{type:2,user:'root',ssh_key:'82'}})
  })
  it('blocks stale images, invalid credentials, cancellation and lock during confirmation',async()=>{
    const send=fixture()
    for(const data of [{...input,password:'short'},{...input,keyId:'82'},{...input,imageId:'retired'}]){
      await expect(reinstallServer(keys,id,data,approve,check,getSignal,send)).rejects.toThrow()
    }
    expect(await reinstallServer(keys,id,input,async()=>false,check,getSignal,send)).toBe(false)
    const verify=vi.fn().mockImplementationOnce(check).mockImplementationOnce(()=>{throw Error('locked')})
    await expect(reinstallServer(keys,id,input,approve,verify,getSignal,send)).rejects.toThrow('locked')
    expect(send.mock.calls.every(([,init])=>!init?.body)).toBe(true)
  })
  it('redacts nested password errors and never repeats a reinstall on uncertain results',async()=>{
    for(const response of [()=>Response.json({code:403,message:'invalid '+secret}),()=>{throw Error(secret)}]){
      const send=fixture(response)
      await expect(reinstallServer(keys,id,input,approve,check,getSignal,send)).rejects.not.toThrow(secret)
      expect(send.mock.calls.filter(([,init])=>init?.body)).toHaveLength(1)
    }
  })
})
