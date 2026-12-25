import {describe,expect,it} from 'vitest'
import {readFileSync} from 'node:fs'
import {dirname} from 'node:path'
import {checkGateway,TeamTerminal,type TeamTicket} from '../src/main/team/gateway'

describe('team gateway',()=>{
  const hash='SHA256:'+'A'.repeat(43)
  const pin={host:'gw.test',port:2222,fingerprint:hash}
  const ticket:TeamTicket={gateway_id:'gw1',gateway_host:pin.host,gateway_port:pin.port,gateway_host_key:hash,
    expires_at:new Date(Date.now()+60000).toISOString(),session_id:'id',ticket:'synthetic'}
  it('requires a valid supplied host, port, fingerprint, assigned gateway and live ticket',()=>{
    expect(checkGateway(ticket,'gw1')).toEqual(pin)
    for(const change of [{gateway_host:'bad/path'},{gateway_port:0},{gateway_host_key:'SHA256:bad'},
      {gateway_id:'gw2'},{expires_at:'invalid'},{expires_at:'2020-01-01T00:00:00Z'},{ticket:''}]){
      expect(()=>checkGateway({...ticket,...change},'gw1')).toThrow()
    }
  })
  it('never opens after local close',()=>{
    const t=new TeamTerminal('id',()=>{},()=>{})
    t.close()
    expect(()=>t.connect(ticket,'gw1',Buffer.alloc(0),80,24)).toThrow(/取消/)
  })
  it.skipIf(!process.env.OPSDESK_FIXTURE)('connects to the Go gateway, changes PTY size, exchanges data and rejects replay',async()=>{
    const file=process.env.OPSDESK_FIXTURE!
    const cli=JSON.parse(readFileSync(file,'utf8')) as TeamTicket & {private_key:string}
    if(cli.gateway_host!=='127.0.0.1'||dirname(file)!==dirname(cli.private_key))throw new Error('Expected isolated loopback fixture')
    const key=readFileSync(cli.private_key)
    let data=''
    let finish!:()=>void;const closed=new Promise<void>(done=>{finish=done})
    const terminal=new TeamTerminal('test',e=>{
      if(e.type==='data')data+=Buffer.from(e.data).toString()
      if(e.type==='closed')finish()
    },()=>{})
    try{
      await terminal.connect(cli,cli.gateway_id,key,80,24)
      terminal.resize(100,36)
      terminal.write('opsdesk-test\nexit\n')
      await closed
      expect(data).toBe('echo:opsdesk-test\n')
      const again=new TeamTerminal('again',()=>{},()=>{})
      try{await expect(again.connect(cli,cli.gateway_id,key,80,24)).rejects.toThrow(/票据|连接|密钥/)}
      finally{again.close()}
    }finally{key.fill(0);terminal.close()}
  },30000)
})
