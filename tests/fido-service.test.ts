import { PassThrough } from 'node:stream'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { manageFido, matchFido, signFido, waitForFido } from '../src/main/fido'

const { launch, exists } = vi.hoisted(() => ({ launch: vi.fn(), exists: vi.fn() }))
vi.mock('electron', () => ({ app: { isPackaged: true } }))
vi.mock('node:child_process', () => ({ execFile: launch }))
vi.mock('node:fs', () => ({ existsSync: exists }))

const original = Object.getOwnPropertyDescriptor(process, 'platform')!
beforeEach(() => {
  Object.defineProperty(process, 'platform', { value: 'win32' })
  launch.mockReset()
  exists.mockReset().mockReturnValue(true)
})
afterEach(() => Object.defineProperty(process, 'platform', original))

const root = 'fixture'
const entry = { id: 'example', application: 'ssh:example', name: 'dev', username: 'dev', handle: 'QQ==', publicKey: 'test' }
function child(replies: object[], error = false) {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough()
  const packets: Record<string, unknown>[] = []
  launch.mockImplementationOnce((_exe, _args, {signal}, finish) => {
    signal.addEventListener('abort', () => finish(new Error('cancel'), '', ''))
    stdin.on('data', buf => {
      packets.push(JSON.parse(buf.toString()))
      const reply = replies.shift()
      if (!reply) return
      queueMicrotask(() => {
        if ('serials' in reply) stdout.write(JSON.stringify(reply)+'\n')
        else {
          stderr.end('touch\n')
          stdout.end(JSON.stringify(reply))
          finish(error?new Error('service'):null,JSON.stringify(reply),'')
        }
      })
    })
    return { stdin, stdout, stderr }
  })
  return packets
}

it('uses the ordinary service client for detection, selection and signing without elevation arguments', async () => {
  const signal = new AbortController().signal
  child([{result:{deviceReady:true}}])
  await waitForFido(root,'runtime',signal)
  child([{result:{matched:entry.id}}])
  expect(await matchFido([entry],undefined,root,'runtime',signal)).toBe(entry)
  const touch = vi.fn()
  const frames = child([{result:{signature:Buffer.alloc(64).toString('base64')}}])
  expect(await signFido(entry,'fixture-pin','challenge',root,'runtime',signal,touch)).toHaveLength(64)
  expect(touch).toHaveBeenCalledOnce()
  expect(frames).toMatchObject([{action:'sign',pin:'fixture-pin'}])
  expect(launch).toHaveBeenCalledTimes(3)
  expect(exists.mock.calls.some(([path]) => path.endsWith('python.exe'))).toBe(false)
  for(const [file,args,options] of launch.mock.calls) {
    expect(file).toBe(join(root,'termdesk-yubikey.exe'))
    expect(args).toEqual(['--client'])
    expect(options).toMatchObject({windowsHide:true,signal})
  }
})

it('keeps the selected serial and PIN on the same private connection', async () => {
  const frames = child([{serials:[10,20]},{result:{entries:[],used:0,limit:99}}])
  const result = await manageFido('read',root,'runtime',new AbortController().signal,vi.fn(),vi.fn(),(keys,submit)=>{
    expect(keys).toEqual([10,20])
    submit({action:'read',serial:20,pin:'fixture-pin'})
  })
  expect(result.used).toBe(0)
  expect(frames).toEqual([{action:'read'},{action:'read',serial:20,pin:'fixture-pin'}])
  expect(launch).toHaveBeenCalledOnce()
})

it('does not retry signing or start a privileged application if the service fails', async () => {
  child([{}],true)
  await expect(signFido(entry,undefined,'challenge',root,'runtime',new AbortController().signal,vi.fn())).rejects.toThrow('服务连接失败')
  expect(launch).toHaveBeenCalledOnce()
})

it('rejects cancellation and releases the hardware slot', async () => {
  const c = new AbortController()
  child([])
  const pending = waitForFido(root,'runtime',c.signal)
  c.abort()
  await expect(pending).rejects.toThrow('取消')
  child([{result:{deviceReady:true}}])
  await waitForFido(root,'runtime',new AbortController().signal)
})

it('never falls back to a direct Python process if the installed client is missing', async () => {
  exists.mockImplementation((path: string) => !path.endsWith('termdesk-yubikey.exe'))
  await expect(waitForFido(root, 'runtime', new AbortController().signal)).rejects.toThrow('内置 FIDO2 运行组件缺失')
  expect(launch).not.toHaveBeenCalled()
})

it('sends the original create action and user fields only after device selection', async () => {
  const frames = child([{serials: [22]}, {result: {entries: [], used: 1, limit: 99}}])
  const selected = {action: 'create', serial: 22, pin: 'fixture-pin', name: '测试', username: 'dev'} as const
  await manageFido('create', root, 'runtime', new AbortController().signal, vi.fn(), vi.fn(), (_, submit) => {
    expect(() => submit({action: 'read', serial: 22, pin: 'fixture-pin'})).toThrow('操作已改变')
    submit(selected)
  })
  expect(frames).toEqual([{action: 'create'}, selected])
  expect(launch).toHaveBeenCalledOnce()
})
