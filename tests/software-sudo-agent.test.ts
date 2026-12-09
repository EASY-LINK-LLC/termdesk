import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import ssh2 from 'ssh2'
import { expect, it, vi } from 'vitest'
import { SoftwareSudoAgent, type ElevationKeys } from '../src/main/softwareSudoAgent'
import { sudoNamespace } from '../src/main/sudoAgent'

import { WorkspacePasswordError } from '../src/shared/security'

const {AgentProtocol,utils}=ssh2
const ns=sudoNamespace(Buffer.from('test host'),'operator')
function field(value:Buffer|string) {
  const data=Buffer.from(value), len=Buffer.alloc(4)
  len.writeUInt32BE(data.length)
  return Buffer.concat([len,data])
}
function payload(message:Buffer,namespace=ns) {
  return Buffer.concat([Buffer.from('SSHSIG'),field(namespace),field(''),field('sha512'),field(createHash('sha512').update(message).digest())])
}
function fixture(privateKey:string) {
  let pem:Buffer|undefined
  const requests:string[]=[]
  const keys:ElevationKeys={
    assertUnlocked:vi.fn(),
    storeElevationKey:(_,data)=>{pem=Buffer.from(data)},
    clearElevationKey:()=>{pem?.fill(0);pem=undefined},
    withElevationKey:async (_,password,sign)=>{if(password!=='fixture')throw Error('denied');return sign(pem!)}
  }
  const agent=SoftwareSudoAgent.prepare('test',Buffer.from(privateKey),undefined,keys,()=>ns,id=>{if(id)requests.push(id)})!
  const remote=new AgentProtocol(true)
  agent.getStream((err,stream)=>{if(err)throw err;remote.pipe(stream!).pipe(remote)})
  const parsed=utils.parseKey(privateKey)
  if(parsed instanceof Error||Array.isArray(parsed))throw Error('fixture key')
  const key=parsed.getPublicSSH()
  function request(data:Buffer) {
    return new Promise<Buffer>((resolve,reject)=>remote.sign(key,data,{hash:'sha512'},(err,signature)=>err?reject(err):resolve(signature!)))
  }
  return {requests,keys,agent,key,request}
}

it.each(['ed25519','rsa','ecdsa'] as const)('requires fresh approval and passes OpenSSH verification with %s',async type=>{
  const key=type==='rsa'?utils.generateKeyPairSync('rsa',{bits:2048}):type==='ecdsa'?utils.generateKeyPairSync('ecdsa',{bits:256}):utils.generateKeyPairSync('ed25519')
  const f=fixture(key.private), dir=mkdtempSync(join(tmpdir(),'td-verify-'))
  try {
    for(let i=0;i<2;i++){
      const message=randomBytes(64)
      const reply=f.request(payload(message))
      await vi.waitFor(()=>expect(f.requests.length).toBe(i+1))
      const id=f.requests[i]
      expect(()=>f.agent.answer('another-request','fixture')).toThrow()
      await f.agent.answer(id,'fixture')
      expect(()=>f.agent.answer(id,'fixture')).toThrow()
      const signature=await reply, algorithm=type==='rsa'?'rsa-sha2-512':key.public.split(' ')[0]
      const envelope=Buffer.concat([Buffer.from('SSHSIG'),Buffer.from([0,0,0,1]),field(f.key),field(ns),field(''),field('sha512'),field(Buffer.concat([field(algorithm),field(signature)]))])
      writeFileSync(join(dir,'allowed'),'operator '+key.public+'\n')
      writeFileSync(join(dir,'signature'),'-----BEGIN SSH SIGNATURE-----\n'+envelope.toString('base64')+'\n-----END SSH SIGNATURE-----\n')
      expect(spawnSync('ssh-keygen',['-Y','verify','-f',join(dir,'allowed'),'-I','operator','-n',ns,'-s',join(dir,'signature')],{input:message}).status).toBe(0)
    }
    expect(f.requests[0]).not.toBe(f.requests[1])
  } finally {f.agent.close();rmSync(dir,{recursive:true,force:true})}
})

it('rejects out-of-scope requests, incorrect credentials, and cancellation during verification',async()=>{
  const f=fixture(utils.generateKeyPairSync('ed25519').private)
  try {
    await expect(f.request(payload(randomBytes(64),'file'))).rejects.toThrow()
    expect(f.requests).toEqual([])
    const denied=expect(f.request(payload(randomBytes(64)))).rejects.toThrow()
    await vi.waitFor(()=>expect(f.requests).toHaveLength(1))
    await expect(f.agent.answer(f.requests[0],'wrong')).rejects.toThrow('denied')
    await denied
    let release!:()=>void
    const gate=new Promise<void>(resolve=>{release=resolve})
    f.keys.withElevationKey=async (_id,_password,sign)=>{await gate;return sign(Buffer.alloc(0))}
    const cancelled=expect(f.request(payload(randomBytes(64)))).rejects.toThrow()
    await vi.waitFor(()=>expect(f.requests).toHaveLength(2))
    const confirmation=f.agent.answer(f.requests[1],'fixture')
    f.agent.cancel()
    release()
    await expect(confirmation).rejects.toThrow('请求已结束')
    await cancelled
  } finally {f.agent.close()}
})

it('keeps only the current signing request available after a password error',async()=>{
  const f=fixture(utils.generateKeyPairSync('ed25519').private)
  const verify=f.keys.withElevationKey
  f.keys.withElevationKey=async (session,password,sign,signal)=>{
    if(password==='incorrect')throw new WorkspacePasswordError('主密码错误或数据库已损坏')
    return verify(session,password,sign,signal)
  }
  try {
    const signature=f.request(payload(randomBytes(64)))
    await vi.waitFor(()=>expect(f.requests).toHaveLength(1))
    const [id]=f.requests
    expect(await f.agent.answer(id,'incorrect')).toEqual({passwordError:'主密码错误或数据库已损坏'})
    expect(()=>f.agent.answer('another-request','fixture')).toThrow()
    await f.agent.answer(id,'fixture')
    expect((await signature).length).toBeGreaterThan(0)
    expect(()=>f.agent.answer(id,'fixture')).toThrow()
  } finally {f.agent.close()}
})
