import { generateKeyPairSync, randomBytes, sign } from 'node:crypto'
import { createRequire } from 'node:module'
import { utils } from 'ssh2'
import { once } from 'node:events'
import type { Duplex } from 'node:stream'
import { expect, it, vi } from 'vitest'
import { ForwardingAgent } from '../src/main/forwardingAgent'
import { SudoAgent } from '../src/main/sudoAgent'
import { sshFingerprint, matchingEndpoint, verifySessionBinding } from '../src/main/sshSessionBinding'
import type { ForwardingState } from '../src/shared/ssh'

function field(value:string|Buffer){
  const data=Buffer.from(value),size=Buffer.alloc(4)
  size.writeUInt32BE(data.length)
  return Buffer.concat([size,data])
}
const host=generateKeyPairSync('ed25519')
const hostKey=Buffer.concat([field('ssh-ed25519'),field(Buffer.from(host.publicKey.export({format:'jwk'}).x!,'base64url'))])
const algorithm='sk-ssh-ed25519@openssh.com'
const key=Buffer.concat([field(algorithm),field(randomBytes(32)),field('ssh:fixture')])
const session=randomBytes(32)
const proof=Buffer.concat([field('ssh-ed25519'),field(sign(null,session,host.privateKey))])
const binding=Buffer.concat([field('session-bind@openssh.com'),field(hostKey),field(session),field(proof),Buffer.of(0)])
const login=(id=session,user='devops',target=hostKey,method='publickey-hostbound-v00@openssh.com')=>
  Buffer.concat([field(id),Buffer.of(50),field(user),field('ssh-connection'),field(method),
    Buffer.of(1),field(algorithm),field(key),field(target)])
const request=(data=login())=>Buffer.concat([field(key),field(data),Buffer.alloc(4)])
const signature=(flags=1)=>Buffer.concat([field(Buffer.alloc(64)),Buffer.of(flags,0,0,0,1)])

function fixture(touchOnly=true){
  const hardware=vi.fn(async (_pin:string|undefined,_challenge:string,_signal:AbortSignal,touch:()=>void)=>{
    touch()
    return signature()
  })
  const identity={publicKey:algorithm+' '+key.toString('base64'),touchOnly,sign:hardware}
  let state:ForwardingState={available:true,enabled:false}
  const agent=new ForwardingAgent(identity,s=>{state=s})
  const sudo=new SudoAgent(identity,()=>'',vi.fn(),undefined,undefined,agent)
  function socket(){
    let stream!:Duplex
    sudo.stream((error,s)=>{if(error)throw error;stream=s as Duplex})
    const send=async(type:number,data=Buffer.alloc(0))=>{
      const result=once(stream,'data')
      stream.write(field(Buffer.concat([Buffer.of(type),data])))
      return (await result)[0] as Buffer
    }
    return {stream,send,bind:(packet=binding)=>send(27,packet),login:(data=login())=>send(13,request(data))}
  }
  return {agent,hardware,socket,get state(){return state}}
}

it.each(['ecdsa-sha2-nistp256','rsa-sha2-256','rsa-sha2-512'])('verifies a %s host proof',algorithm=>{
  const pair=algorithm.startsWith('rsa')?utils.generateKeyPairSync('rsa',{bits:2048}):utils.generateKeyPairSync('ecdsa',{bits:256})
  const parsed=utils.parseKey(pair.private)
  if(parsed instanceof Error || Array.isArray(parsed))throw Error('test key parse failed')
  const signed=parsed.sign(session,algorithm.endsWith('512')?'sha512':'sha256')
  if(signed instanceof Error)throw signed
  const {convertSignature}=createRequire(import.meta.url)('ssh2/lib/protocol/utils.js')
  const signature=Buffer.concat([field(algorithm),field(convertSignature(signed,parsed.type))])
  const packet=Buffer.concat([field('session-bind@openssh.com'),field(parsed.getPublicSSH()),field(session),field(signature),Buffer.of(0)])
  expect(verifySessionBinding(packet).fingerprint).toBe(sshFingerprint(parsed.getPublicSSH()))
  packet[packet.length-2]^=1
  expect(()=>verifySessionBinding(packet)).toThrow()
})

it('labels the target only from a unique local trust record',()=>{
  const fingerprint=sshFingerprint(hostKey)
  const known={'[test]:22':fingerprint}
  expect(matchingEndpoint(JSON.stringify(known),fingerprint)).toBe('[test]:22')
  expect(matchingEndpoint(JSON.stringify(known),'other')).toBeUndefined()
  expect(matchingEndpoint(undefined,fingerprint)).toBeUndefined()
  expect(matchingEndpoint(JSON.stringify({...known,'[alias]:22':fingerprint}),fingerprint)).toBeUndefined()
})

it('isolates enabled sessions and invalidates sockets across off/on and close',async()=>{
  const a=fixture(),b=fixture(),old=a.socket()
  expect((await old.bind())[4]).toBe(5)
  expect((await old.send(11)).readUInt32BE(5)).toBe(0)
  a.agent.setEnabled(true)
  expect((await b.socket().bind())[4]).toBe(5)
  const s=a.socket()
  expect((await s.bind())[4]).toBe(6)
  expect((await s.send(11)).readUInt32BE(5)).toBe(1)
  a.agent.setEnabled(false)
  a.agent.setEnabled(true)
  expect((await s.login())[4]).toBe(5)
  a.agent.close()
  expect(()=>a.agent.setEnabled(true)).toThrow()
  expect(a.hardware).not.toHaveBeenCalled()
})

it('rejects missing, forged, intermediate and repeated destination proofs',async()=>{
  const a=fixture()
  a.agent.setEnabled(true)
  expect((await a.socket().login())[4]).toBe(5)
  for(const offset of [binding.length-1,binding.length-2,0]){
    const packet=Buffer.from(binding)
    packet[offset]^=1
    const s=a.socket()
    expect((await s.bind(packet))[4]).toBe(5)
    expect((await s.login())[4]).toBe(5)
  }
  const s=a.socket()
  await s.bind()
  expect((await s.bind())[4]).toBe(5)
  expect((await s.login())[4]).toBe(5)
  expect(a.state.request).toBeUndefined()
  expect(a.hardware).not.toHaveBeenCalled()
})

it('prompts for every verified login without a local trust record',async()=>{
  const a=fixture()
  a.agent.setEnabled(true)
  let previous=''
  for(const answer of ['cancel','confirm','confirm'] as const){
    const s=a.socket()
    expect((await s.bind())[4]).toBe(6)
    expect(a.state.request).toBeUndefined()
    const result=s.login()
    const request=a.state.request!
    expect(request).toMatchObject({username:'devops',fingerprint:sshFingerprint(hostKey),stage:'confirm'})
    expect(request.matchedEndpoint).toBeUndefined()
    expect(request.requestId).not.toBe(previous)
    expect(()=>a.agent.answer(previous,'confirm')).toThrow()
    a.agent.answer(request.requestId,answer)
    expect((await result)[4]).toBe(answer==='confirm'?14:5)
    previous=request.requestId
  }
  expect(a.hardware).toHaveBeenCalledTimes(2)
})

it('requires a complete host-bound login on the same agent stream',async()=>{
  const a=fixture()
  a.agent.setEnabled(true)
  for(const invalid of [Buffer.from('arbitrary data'),login(randomBytes(32)),login(session,'dev\nops'),
    login(session,'user',randomBytes(48)),login(session,'user',hostKey,'publickey'),Buffer.concat([login(),Buffer.of(0)])]){
    const s=a.socket()
    await s.bind()
    expect((await s.login(invalid))[4]).toBe(5)
  }
  const s=a.socket()
  expect((await s.send(13,Buffer.of(0)))[4]).toBe(5)
  expect((await s.bind())[4]).toBe(6)
  expect((await a.socket().login())[4]).toBe(5)
  expect(a.state.request).toBeUndefined()
  expect(a.hardware).not.toHaveBeenCalled()
})

it('requires a fresh confirmation, local PIN and touch and permits only one request',async()=>{
  const a=fixture(false)
  a.agent.setEnabled(true)
  const s=a.socket(),other=a.socket()
  await s.bind()
  await other.bind()
  const result=s.login()
  expect(a.state.request).toMatchObject({fingerprint:sshFingerprint(hostKey),username:'devops',stage:'confirm'})
  const id=a.state.request!.requestId
  expect(()=>a.agent.answer('other','confirm')).toThrow()
  expect((await other.login())[4]).toBe(5)
  a.agent.answer(id,'confirm')
  await vi.waitFor(()=>expect(a.state.request?.stage).toBe('pin'))
  expect(a.hardware).not.toHaveBeenCalled()
  a.agent.answer(id,'pin','fixture')
  expect((await result)[4]).toBe(14)
  expect(a.hardware).toHaveBeenCalledOnce()
  expect((await s.login())[4]).toBe(5)
  expect(a.state.request).toBeUndefined()
})

it.each(['disable','cancel','close','no touch','disconnect'])('discards signatures on %s',async reason=>{
  const a=fixture()
  a.agent.setEnabled(true)
  let finish!:(value:ReturnType<typeof signature>)=>void
  a.hardware.mockImplementation(()=>new Promise(resolve=>{finish=resolve}))
  const s=a.socket()
  await s.bind()
  const result=s.login()
  const id=a.state.request!.requestId
  a.agent.answer(id,'confirm')
  if(reason==='cancel')a.agent.answer(id,'cancel')
  if(reason==='disable')a.agent.setEnabled(false)
  if(reason==='close')a.agent.close()
  if(reason==='disconnect'){
    s.stream.destroy()
    await once(s.stream,'close')
    expect(a.hardware.mock.calls[0][2].aborted).toBe(true)
  }
  finish(signature(reason==='no touch'?0:1))
  if(reason!=='disconnect')expect((await result)[4]).toBe(5)
  expect(a.state.request).toBeUndefined()
  expect(()=>a.agent.answer(id,'confirm')).toThrow()
})

it('withdraws unanswered requests on timeout',async()=>{
  const a=fixture()
  a.agent.setEnabled(true)
  const s=a.socket()
  await s.bind()
  vi.useFakeTimers({toFake:['setTimeout','clearTimeout']})
  try{
    const result=s.login()
    vi.advanceTimersByTime(90000)
    expect((await result)[4]).toBe(5)
    expect(a.state.request).toBeUndefined()
    expect(a.hardware).not.toHaveBeenCalled()
  }finally{vi.useRealTimers()}
})
