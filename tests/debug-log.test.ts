import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createDebugLog } from '../src/main/debugLog'

const directories:string[]=[]
function fixture() {
  const directory=mkdtempSync(join(tmpdir(),'termdesk-debug-'))
  directories.push(directory)
  return {directory,file:join(directory,'termdesk-debug.log')}
}
afterEach(()=>{
  vi.restoreAllMocks()
  for(const directory of directories.splice(0))rmSync(directory,{recursive:true,force:true})
})

it('prints IPC lifecycle in the launching terminal and persists matching sanitized records',async()=>{
  const {directory,file}=fixture()
  const terminal=vi.spyOn(console,'info').mockImplementation(()=>{})
  const log=createDebugLog(directory)
  const secret='fixture-secret-not-for-logs'
  await expect(log.ipc('vault:export-credential',4,async()=>secret)).resolves.toBe(secret)
  await log.ipc('ssh:write',4,async()=>{})
  const error=Object.assign(new Error('permission denied '+secret),{code:'EACCES'})
  await expect(log.ipc('ssh:write',4,async()=>{throw error})).rejects.toBe(error)
  const lines=readFileSync(file,'utf8').trimEnd().split('\n')
  expect(terminal.mock.calls).toEqual(lines.map(line=>['[TermDesk]',line]))
  expect(lines.join('\n')).not.toContain(secret)
  const records=lines.map(line=>JSON.parse(line))
  expect(records.map(row=>row.event)).toEqual(['ipc.start','ipc.done','ipc.error'])
  expect(records[1].request).toBe(records[0].request)
  expect(records[2]).toMatchObject({channel:'ssh:write',windowId:4,code:'EACCES',reason:'permission'})
})

it('retains the previous log when the file reaches its size limit',()=>{
  const {directory,file}=fixture()
  vi.spyOn(console,'info').mockImplementation(()=>{})
  writeFileSync(file,Buffer.alloc(2*1024*1024,32))
  createDebugLog(directory).write('app.start')
  expect(JSON.parse(readFileSync(file,'utf8')).event).toBe('app.start')
  expect(readFileSync(file+'.1').length).toBe(2*1024*1024)
})
