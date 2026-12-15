import { expect, it, vi } from 'vitest'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dialog, type BrowserWindow } from 'electron'
import type { RdpRuntime } from '../src/main/rdp'
import { RdpPortSettings, rdpPortScript } from '../src/main/rdpPortSettings'

vi.mock('electron',()=>({app:{getPath:()=>tmpdir()},dialog:{showSaveDialog:vi.fn()}}))
function setup(){
  const service=new RdpPortSettings({} as BrowserWindow)
  const invoke=vi.fn((action:string,_value:unknown)=>{if(action==='connected-port')return 3389})
  return {service,runtime:{invoke} as unknown as RdpRuntime,invoke}
}
it.each([0,65536,1.5,NaN,3389,'33221;exit'])('rejects invalid or unchanged port %s',port=>{
  expect(()=>rdpPortScript(3389,port as number)).toThrow('端口')
})
it('generates a Windows PowerShell script scoped to the native RDP listener',()=>{
  const script=rdpPortScript(3389,22289)
  expect(script.startsWith('\uFEFF')).toBe(true)
  expect(script).toContain('$expected = 3389\r\n$newPort = 22289')
  expect(script).toContain('WinStations\\RDP-Tcp')
  for(const check of ['IsInRole(', '$currentPort -ne $expected','GetActiveTcpListeners()', 'GetActiveUdpListeners()', '输入新端口']){
    expect(script.indexOf(check)).toBeGreaterThan(0)
    expect(script.indexOf(check)).toBeLessThan(script.indexOf('Set-ItemProperty'))
  }
  expect(script).not.toMatch(/Restart-(Service|Computer)|New-NetFirewallRule|Set-LocalUser|Gateway|[Pp]assword|ExecutionPolicy/)
})
it('only offers a script file to the requesting session and cleans it up on disconnect',async()=>{
  const {service,runtime,invoke}=setup()
  await service.deliver(runtime,'session-1',22289,'send',()=>{})
  const call=invoke.mock.calls.find(([action])=>action==='send-local-files')![1] as {id:string;paths:string[]}
  expect(call.id).toBe('session-1')
  expect(await readFile(call.paths[0],'utf8')).toEqual(rdpPortScript(3389,22289))
  service.end('session-1')
  await vi.waitFor(async()=>{await expect(readFile(call.paths[0])).rejects.toMatchObject({code:'ENOENT'})})
})
it('checks session access after staging and before sending',async()=>{
  const {service,runtime,invoke}=setup()
  const guard=vi.fn().mockImplementationOnce(()=>{}).mockImplementation(()=>{throw Error('locked')})
  await expect(service.deliver(runtime,'id',22289,'send',guard)).rejects.toThrow('locked')
  expect(invoke.mock.calls.map(([action])=>action)).not.toContain('send-local-files')
})
it('saving or cancelling a local script never sends a command to the desktop',async()=>{
  const {service,runtime,invoke}=setup()
  const dir=await mkdtemp(join(tmpdir(),'rdp-port-test-'))
  try{
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({canceled:true,filePath:''})
    expect(await service.deliver(runtime,'id',22289,'save',()=>{})).toBe(false)
    const filePath=join(dir,'port.ps1')
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({canceled:false,filePath})
    expect(await service.deliver(runtime,'id',22289,'save',()=>{})).toBe(true)
    expect(await readFile(filePath,'utf8')).toBe(rdpPortScript(3389,22289))
    expect(invoke.mock.calls.every(([action])=>action==='connected-port')).toBe(true)
  }finally{await rm(dir,{recursive:true,force:true})}
})
