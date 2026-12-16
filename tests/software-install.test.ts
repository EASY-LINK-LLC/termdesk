import { databaseCompose, dockerDatabases } from '../src/shared/dockerDatabase'
import { EventEmitter } from 'node:events'
import { execFileSync } from 'node:child_process'
import type { ClientChannel } from 'ssh2'
import { describe, expect, it } from 'vitest'
import { waitForInstall, reviewedInstall, removeCommand, softwareProduct, databaseActionScript } from '../src/main/softwareInstall'
import type { SoftwareChoice, SoftwareCatalog, SoftwareInventory } from '../src/shared/software'

const choice:SoftwareChoice={name:'docker-ce',version:'3:29.0-1',action:'install',preferred:true,
  packages:{'docker-ce':'3:29.0-1','docker-ce-cli':'1:29.0-1','docker-compose-plugin':'2.40-1'}}
const catalog:SoftwareCatalog={manager:'dnf',installed:{},choices:[choice],reason:''}
const request={product:'docker' as const,manager:catalog.manager,choice}

describe('host software installation',()=>{
  it('allows a reviewed systemd install from the services page and rejects upgrades and removal',()=>{
    const systemd={name:'systemd',version:'255.1',packages:{systemd:'255.1'},action:'install' as const,preferred:true}
    const current:SoftwareCatalog={manager:'apt',installed:{},choices:[systemd],reason:''}
    const selection={product:'systemd' as const,manager:current.manager,choice:systemd}
    expect(reviewedInstall(selection,current).packages).toEqual(systemd.packages)
    const upgrade={...systemd,action:'upgrade' as const}
    expect(()=>reviewedInstall({...selection,choice:upgrade},{...current,choices:[upgrade]})).toThrow('已安装')
    expect(()=>removeCommand({product:'systemd',packages:systemd.packages} as never,{} as SoftwareInventory)).toThrow('仅支持安装')
  })
  it('submits one pinned transaction for Docker and checks the Compose CLI afterwards',()=>{
    expect(reviewedInstall(request,catalog)).toEqual({product:'docker',manager:'dnf',packages:choice.packages,downgrade:false})
  })
  it('requires the same reviewed package set and action at dispatch',()=>{
    for(const changed of [{...choice,action:'upgrade' as const},{...choice,packages:{...choice.packages,'docker-compose-plugin':'2.41-1'}}])
      expect(()=>reviewedInstall(request,{...catalog,choices:[changed]})).toThrow('刷新')
  })
  it('rejects an incomplete Docker transaction and invalid remote metadata',()=>{
    for(const packages of [{'docker-ce':choice.version},{...choice.packages,unexpected:'1'},{...choice.packages,'docker-compose-plugin':"2'bad"}]){
      const modified={...choice,packages} as SoftwareChoice
      expect(()=>reviewedInstall({...request,choice:modified},{...catalog,choices:[modified]})).toThrow()
    }
    expect(()=>softwareProduct({product:'nodejs'})).toThrow()
  })
})

describe('software removal',()=>{
  const current:SoftwareInventory={manager:'apt',products:{
    docker:{'docker.io':'27','docker-compose-v2':'2'}, nginx:{}, mysql:{}, postgresql:{}, redis:{}, supervisor:{}
  }}
  const selection={product:'docker' as const,manager:current.manager,packages:{'docker-compose-v2':'2'}}
  it('removes only selected packages without purge or automatic dependency cleanup',()=>{
    expect(removeCommand(selection,current)).toBe("/usr/bin/apt-get -o APT::Get::AutomaticRemove=false -o APT::Get::Assume-Yes=false remove 'docker-compose-v2'")
    expect(removeCommand({...selection,manager:'dnf'},{...current,manager:'dnf'})).toContain('clean_requirements_on_remove=False')
  })
  it('rejects stale, empty, cross-product and unexpected package selections',()=>{
    for(const packages of [{},{'docker.io':'26'},{nginx:'1'},{"docker.io;echo":'27'}])
      expect(()=>removeCommand({...selection,packages:packages as Record<string,string>},current)).toThrow()
  })
})

it.each([0,42])('waits for the actual package transaction exit code %s',async code=>{
  const channel=new EventEmitter() as ClientChannel
  const done=waitForInstall(channel,"/bin/sh -c 'exit "+code+"'",line=>{
    channel.emit('data',Buffer.from(line+'\r\n'))
    const output=execFileSync('/bin/sh',['-c',line])
    for(const byte of output)channel.emit('data',Buffer.from([byte]))
  },new AbortController().signal)
  if(code)await expect(done).rejects.toThrow('安装失败')
  else await expect(done).resolves.toBeUndefined()
  expect(channel.listenerCount('data')).toBe(0)
})


it.each(['mysql','postgresql','redis'] as const)('restricts %s to a reviewed Docker operation',product=>{
  expect(()=>softwareProduct({product})).toThrow('仅支持 Docker')
  expect(()=>databaseActionScript({product,action:'deploy',port:0,tag:'17'})).toThrow('端口')
  expect(()=>databaseActionScript({product,action:'deploy',port:1234,tag:'other/image'})).toThrow('镜像版本')
  expect(()=>databaseActionScript({product,action:'remove',containerId:'other'})).toThrow('选择')
  expect(databaseActionScript({product,action:'remove',containerId:'f'.repeat(64)})).toContain('manage_database(*')
})

it.each(['mysql','postgresql','redis'] as const)('checks %s readiness and binds only to loopback',product=>{
  const spec=dockerDatabases[product]
  const {text}=databaseCompose(product,12345,spec.tags[0])
  expect(text).toContain('127.0.0.1:12345:'+spec.port)
  expect(text).toContain('./data:'+spec.mount)
  expect(text).toContain('stop_grace_period: 60s')
  expect(text).toContain('healthcheck:')
  expect(text).toContain('max-size: "20m"')
  expect(text).toContain('$'+'{DB_PASSWORD:?')
  expect(text).toContain(product==='redis'?'redis-cli --raw ping':'SELECT 1')
  if(product==='redis'){
    expect(text).toContain('--appendonly yes')
    expect(text).not.toContain('--requirepass')
  }
})
