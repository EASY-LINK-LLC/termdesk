import { expect, it, vi } from 'vitest'
import { utils } from 'ssh2'
import { FidoAgent } from '../src/main/fidoAgent'

it('only retries a remote touch once when publickey authentication is still allowed',async()=>{
  const publicKey=utils.generateKeyPairSync('ed25519').public
  const key=utils.parseKey(publicKey)
  if(key instanceof Error||Array.isArray(key))throw Error('fixture')
  for(const [methods,partial,flags,retry] of [
    [['publickey'],false,1,true],[['password'],false,1,false],[['publickey'],true,1,false],[['publickey'],false,5,false]
  ] as const){
    const agent=new FidoAgent({publicKey,remoteRoute:'mac',sign:vi.fn()},vi.fn(),vi.fn())
    agent.signRequest=async()=>Buffer.alloc(69,flags)
    expect(agent.nextAuthentication(null,false)).toBe('agent')
    await new Promise<void>((resolve,reject)=>agent.sign(key,Buffer.alloc(32),error=>error?reject(error):resolve()))
    expect(agent.nextAuthentication([...methods],partial)).toBe(retry?'agent':false)
    expect(agent.retryingWithPin).toBe(retry)
    if(retry)expect(agent.nextAuthentication(['publickey'],false)).toBe(false)
    agent.cancel()
  }
})

it('blocks a FIDO prompt before device selection and ignores a late result after cancellation', async () => {
  const publicKey = utils.generateKeyPairSync('ed25519').public
  let finish!: (data: Buffer) => void
  const sign = vi.fn(() => new Promise<Buffer>(resolve => { finish = resolve }))
  const select = vi.fn(async () => ({ publicKey, sign }))
  const insert = vi.fn()
  const beforePrompt = () => { throw new Error('cooldown') }
  const blocked = new FidoAgent({ publicKey, sign, select, beforePrompt }, vi.fn(), vi.fn(), insert)
  const error = await new Promise(resolve => blocked.getIdentities(err => resolve(err)))
  expect(error).toMatchObject({ message: 'cooldown' })
  expect(select).not.toHaveBeenCalled()
  expect(insert).not.toHaveBeenCalled()
  expect(blocked.waitingForKey).toBe(false)

  const agent = new FidoAgent({ publicKey, sign, touchOnly: true }, vi.fn(), vi.fn(), insert)
  const key = utils.parseKey(publicKey)
  if (key instanceof Error || Array.isArray(key)) throw Error('fixture')
  const done = vi.fn()
  agent.sign(key, Buffer.alloc(32), done)
  expect(agent.waitingForKey).toBe(true)
  expect(sign).toHaveBeenCalledOnce()
  agent.cancel()
  expect(agent.waitingForKey).toBe(false)
  finish(Buffer.alloc(64))
  await new Promise(resolve => setImmediate(resolve))
  expect(done).not.toHaveBeenCalled()
})
