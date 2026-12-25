import {PassThrough} from 'node:stream'
import {EventEmitter} from 'node:events'
import {createHash} from 'node:crypto'
import {beforeEach,expect,it,vi} from 'vitest'
import type {BrowserWindow} from 'electron'
import {signTeam,withTeamSignature} from '../src/main/team/signer'

const fixture=vi.hoisted(()=>({
  approve:false,preview:'',closed:false,stop:()=>{},reply:()=>{},kill:vi.fn(),sent:vi.fn(),
  requestPin:false,enterPin:false,prompt:'',unplug:()=>{},purpose:'grant.issue',blocked:'',instance:'',policy:'',
  keepOriginal:false,action:'',digest:''
}))
vi.mock('electron',()=>({
  app:{isPackaged:false,getAppPath:()=>process.cwd()},
  BrowserWindow:class extends EventEmitter {
    webContents=Object.assign(new EventEmitter(),{
      setWindowOpenHandler:()=>{},
      executeJavaScriptInIsolatedWorld:(_:number,[{code}]:{code:string}[])=>{
        if(code.includes('正在核对签署回执'))return Promise.resolve()
        if(fixture.preview){
          fixture.prompt=code
          return fixture.enterPin?Promise.resolve('sample'):new Promise(()=>{})
        }
        fixture.preview=code
        return fixture.approve?Promise.resolve(fixture.keepOriginal?'original':true):new Promise(()=>{})
      }
    })
    constructor(){
      super()
      fixture.stop=()=>this.destroy()
    }
    setMenu(){}
    show(){}
    loadFile(){return Promise.resolve()}
    destroy(){fixture.closed=true;this.emit('closed')}
    isDestroyed(){return fixture.closed}
  }
}))
vi.mock('../src/main/team/review.html?asset',()=>({default:'review.html'}))
vi.mock('node:child_process',()=>({
  spawn:()=>{
    const stdin=new PassThrough(),stdout=new PassThrough()
    let payload=''
    stdin.on('data',data=>{
      const req=JSON.parse(data)
      if(req.Payload){
        payload=req.Payload
        const rows=[['purpose',fixture.purpose],['org_id','lab'],['asset_id','web-01']]
        if(fixture.action)rows.push(['action',fixture.action],['plan_digest',fixture.digest||req.Digest],['plan_id',req.PlanID])
        if(fixture.blocked)rows.push(['safety_blocked',fixture.blocked])
        if(fixture.instance)rows.push(['instance_id',fixture.instance])
        if(fixture.policy)rows.push(['require_piv',fixture.policy])
        stdout.write(JSON.stringify({key_id:'synthetic',rows})+'\n')
      }else{
        fixture.sent(req)
        if(req.Confirm&&fixture.requestPin){
          stdout.write(JSON.stringify({request_pin:true})+'\n')
          return
        }
        fixture.reply=()=>stdout.write(JSON.stringify({key_id:'synthetic',payload,signature:'synthetic'})+'\n')
      }
    })
    const child=Object.assign(new EventEmitter(),{stdin,stdout,kill:()=>{fixture.kill();stdout.end()}})
    fixture.unplug=()=>child.emit('exit',1)
    return child
  }
}))

const who={org_id:'lab',user_id:'review',device_id:'device',role:'system',name:'review',expires_at:new Date(Date.now()+60000).toISOString()}
const begin=(signal:AbortSignal,role='system')=>signTeam({} as BrowserWindow,{...who,role},'https://ops.test','e30=',signal)
beforeEach(()=>{
  fixture.closed=false;fixture.approve=false;fixture.preview=''
  fixture.requestPin=fixture.enterPin=false;fixture.prompt=''
  fixture.purpose='grant.issue'
  fixture.blocked=''
  fixture.instance=fixture.policy=''
  fixture.keepOriginal=false
  fixture.action=fixture.digest=''
  fixture.sent.mockClear();fixture.kill.mockClear()
})
it.each(['member.create','member.disable','member.remove','member.role','member.require-piv','organization.create'])('rejects retired signing purpose %s',async purpose=>{
  fixture.purpose=purpose
  await expect(begin(new AbortController().signal)).rejects.toThrow(/不支持/)
  expect(fixture.preview).toBe('')
  expect(fixture.sent).not.toHaveBeenCalled()
})
it('rejects retired membership actions regardless of instance',async()=>{
  fixture.purpose='member.enable'
  for(const instance of ['','a'.repeat(32)]){
    fixture.instance=instance
    await expect(signTeam({} as BrowserWindow,who,'https://ops.test','e30=',new AbortController().signal,
      {flow:'identity',instance:'b'.repeat(32)})).rejects.toThrow(/不支持/)
  }
  expect(fixture.preview).toBe('')
  expect(fixture.sent).not.toHaveBeenCalled()
})
it('does not start the signer for an unprivileged role',async()=>{
  await expect(begin(new AbortController().signal,'member')).rejects.toThrow(/签署权限/)
  expect(fixture.preview).toBe('')
})
it('displays local native review fields then discards closing the consent window',async()=>{
  const pending=begin(new AbortController().signal)
  await vi.waitFor(()=>expect(fixture.preview).toContain('web-01'))
  expect(fixture.preview).toContain('review')
  fixture.stop()
  await expect(pending).rejects.toThrow(/取消/)
  expect(fixture.sent).not.toHaveBeenCalled()
  expect(fixture.kill).toHaveBeenCalledOnce()
})
it('requires explicit consent but sends no PIN for touch-only 9C',async()=>{
  fixture.approve=true
  const pending=begin(new AbortController().signal)
  await vi.waitFor(()=>expect(fixture.sent).toHaveBeenCalledWith({Confirm:true}))
  expect(fixture.prompt).toBe('')
  fixture.reply()
  await pending
})
it('cancels during a device PIN request without sending a PIN',async()=>{
  fixture.approve=fixture.requestPin=true
  const pending=begin(new AbortController().signal)
  await vi.waitFor(()=>expect(fixture.prompt).toContain('验证 PIN'))
  fixture.stop()
  await expect(pending).rejects.toThrow(/取消/)
  expect(fixture.sent).toHaveBeenCalledOnce()
  expect(fixture.kill).toHaveBeenCalledOnce()
})
it('ignores a reply racing lock or logout during touch',async()=>{
  fixture.approve=true
  const controller=new AbortController()
  const pending=begin(controller.signal)
  await vi.waitFor(()=>expect(fixture.sent).toHaveBeenCalledOnce())
  fixture.reply()
  controller.abort()
  await expect(pending).rejects.toThrow(/取消/)
  expect(fixture.closed).toBe(true)
  expect(fixture.kill).toHaveBeenCalledOnce()
})
it('returns only the reviewed envelope for an active operation',async()=>{
  fixture.approve=fixture.requestPin=fixture.enterPin=true
  const pending=begin(new AbortController().signal)
  await vi.waitFor(()=>expect(fixture.sent).toHaveBeenCalledTimes(2))
  expect(fixture.sent).toHaveBeenNthCalledWith(1,{Confirm:true})
  expect(fixture.sent).toHaveBeenNthCalledWith(2,{PIN:'sample'})
  fixture.reply()
  await expect(pending).resolves.toEqual({key_id:'synthetic',payload:'e30=',signature:'synthetic'})
  expect(fixture.closed).toBe(true)
})
it.each([false,true])('cancels an open confirmation or PIN prompt when its reader exits (PIN=%s)',async pin=>{
  fixture.approve=fixture.requestPin=pin
  const pending=begin(new AbortController().signal)
  await vi.waitFor(()=>expect(pin?fixture.prompt:fixture.preview).not.toBe(''))
  fixture.unplug()
  await expect(pending).rejects.toThrow(/钥匙已移除/)
  expect(fixture.sent).toHaveBeenCalledTimes(pin?1:0)
  expect(fixture.closed).toBe(true)
})
it('blocks a reviewer using the operator key before displaying consent',async()=>{
  fixture.purpose='mode.open'
  const pending=signTeam({} as BrowserWindow,who,'https://ops.test','e30=',new AbortController().signal,
    {flow:'operation',planId:'a'.repeat(32),action:'mode.open',digest:'b'.repeat(64),excludeKey:'synthetic'})
  await expect(pending).rejects.toThrow(/另一把/)
  expect(fixture.preview).toBe('')
  expect(fixture.sent).not.toHaveBeenCalled()
})
const op={flow:'operation' as const,planId:'a'.repeat(32),action:'host.reboot',digest:createHash('sha256').update('{}').digest('hex')}
it.each([false,true])('keeps a scoped save choice without adding a field to the signed envelope (opt-in=%s)',async keep=>{
  fixture.approve=fixture.requestPin=fixture.enterPin=true
  fixture.purpose='operation.execute'
  fixture.action=op.action
  fixture.keepOriginal=keep
  const finish=vi.fn()
  const pending=withTeamSignature({} as BrowserWindow,who,'https://ops.test','e30=',new AbortController().signal,op,async(envelope,copy)=>{
    expect(envelope).toEqual({key_id:'synthetic',payload:'e30=',signature:'synthetic'})
    expect(Boolean(copy)).toBe(keep)
    await new Promise(resolve=>setTimeout(resolve,0))
    if(copy){
      expect(copy.window.isDestroyed()).toBe(false)
      expect(copy.signal.aborted).toBe(false)
    }
    finish()
    return copy?.signal
  })
  await vi.waitFor(()=>expect(fixture.sent).toHaveBeenCalledTimes(2))
  expect(finish).not.toHaveBeenCalled()
  expect(fixture.preview).toContain(op.digest)
  fixture.reply()
  const signal=await pending
  expect(finish).toHaveBeenCalledOnce()
  expect(fixture.closed).toBe(true)
  if(keep)expect(signal?.aborted).toBe(true)
})
it.each(['digest','action','ineligible'])('refuses an inconsistent or ineligible original request (%s)',async which=>{
  fixture.purpose='operation.execute'
  fixture.approve=fixture.keepOriginal=true
  fixture.action=which==='action'?'os.upgrade':which==='ineligible'?'os.patch':op.action
  if(which==='digest')fixture.digest='f'.repeat(64)
  const finish=vi.fn()
  await expect(withTeamSignature({} as BrowserWindow,who,'https://ops.test','e30=',new AbortController().signal,
    which==='ineligible'?{...op,action:'os.patch'}:op,finish)).rejects.toThrow(/摘要|未确认/)
  expect(fixture.sent).not.toHaveBeenCalled()
  expect(finish).not.toHaveBeenCalled()
})
it('restricts offline and signed-in flows to their own purposes',async()=>{
  await expect(signTeam({} as BrowserWindow,undefined,'','e30=',new AbortController().signal,{flow:'emergency'})).rejects.toThrow(/用途/)
  fixture.purpose='safety.recover'
  await expect(begin(new AbortController().signal)).rejects.toThrow(/用途/)
  fixture.purpose='signer.recover'
  await expect(begin(new AbortController().signal)).rejects.toThrow(/用途/)
  fixture.purpose='host.recover'
  await expect(begin(new AbortController().signal)).rejects.toThrow(/用途/)
  await expect(signTeam({} as BrowserWindow,undefined,'','e30=',new AbortController().signal,{flow:'emergency'})).rejects.toThrow(/用途/)
  expect(fixture.preview).toBe('')
  expect(fixture.sent).not.toHaveBeenCalled()
})
it.each(['true','false',''])('distinguishes inspection under a safety block from normal recovery (%s)',async blocked=>{
  fixture.purpose='host.recover'
  fixture.blocked=blocked
  const pending=signTeam({} as BrowserWindow,undefined,'','e30=',new AbortController().signal,
    {flow:'host',actor:'reviewer',instance:'f'.repeat(32)})
  if(!blocked){
    await expect(pending).rejects.toThrow(/熔断状态/)
    expect(fixture.preview).toBe('')
  }else{
    await vi.waitFor(()=>expect(fixture.preview).toContain(blocked==='true'?'熔断期间核实处置 · 保持阻断':'解除故障主机隔离'))
    if(blocked==='true')expect(fixture.preview).not.toContain('解除故障主机隔离')
    fixture.stop()
    await expect(pending).rejects.toThrow(/取消/)
  }
  expect(fixture.sent).not.toHaveBeenCalled()
})
