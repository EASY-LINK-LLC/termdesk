import { describe, expect, it, vi } from 'vitest'
import { AgentProtocol } from 'ssh2'
import verifier from '../src/main/sudo-auth.sh?raw'
import { SudoAgent, sudoChallenge, sudoNamespace } from '../src/main/sudoAgent'

function field(value: Buffer | string) {
  const bytes = Buffer.from(value), length = Buffer.alloc(4)
  length.writeUInt32BE(bytes.length)
  return Buffer.concat([length,bytes])
}

describe('forwarded FIDO2 sudo signing scope', () => {
  const hostKey = Buffer.from('verified server key')
  const namespace = sudoNamespace(hostKey,'devops')
  const request = (ns:string, digest=Buffer.alloc(64), reserved='') => Buffer.concat([
    Buffer.from('SSHSIG'), field(ns), field(reserved), field('sha512'), field(digest)
  ])

  it('accepts a complete sudo SSHSIG for the session account and host', () => {
    expect(sudoChallenge(request(namespace),namespace)).toBe(true)
  })
  it('withdraws a remote confirmation on lock and discards a late touch',async()=>{
    const kind='sk-ssh-ed25519@openssh.com'
    const blob=Buffer.concat([field(kind),field(Buffer.alloc(32,1)),field('ssh:fixture')])
    const identity={publicKey:kind+' '+blob.toString('base64'),sign:vi.fn()}
    let finish!:(signature:Buffer)=>void
    const sign=vi.fn((_data:Buffer,_signal:AbortSignal)=>new Promise<Buffer>(resolve=>{finish=resolve}))
    const progress=vi.fn()
    const agent=new SudoAgent(identity,()=>namespace,progress,sign)
    const client=new AgentProtocol(true)
    agent.stream((err,stream)=>{if(err)throw err;client.pipe(stream!).pipe(client)})
    const response=new Promise<Buffer>((resolve,reject)=>client.sign(blob,request(namespace),{},(err,sig)=>err?reject(err):resolve(sig!)))
    await vi.waitFor(()=>expect(sign).toHaveBeenCalledOnce())
    agent.cancel()
    expect(sign.mock.calls[0][1].aborted).toBe(true)
    finish(Buffer.alloc(69,5))
    await expect(response).rejects.toThrow()
    expect(identity.sign).not.toHaveBeenCalled()
    expect(progress.mock.calls.flat()).toEqual(['insert','closed'])
    client.destroy()
    agent.close()
  })
  it('rejects different hosts, accounts, formats and signature purposes', () => {
    for(const data of [
      request(sudoNamespace(hostKey,'root')),request(sudoNamespace(Buffer.from('another host'),'devops')),
      request('file'),request(namespace,Buffer.alloc(32)),request(namespace,Buffer.alloc(64),'unused'),
      Buffer.concat([request(namespace),Buffer.from([0])]),Buffer.from('ssh-userauth')
    ]) expect(sudoChallenge(data,namespace)).toBe(false)
  })
})

it.skipIf(process.platform==='win32')('relays a real OpenSSH ssh-keygen SSHSIG request to the remote approval handler',async()=>{
  const {createServer}=await import('node:net')
  const {execFile}=await import('node:child_process')
  const {mkdtemp,writeFile,readFile,rm}=await import('node:fs/promises')
  const {generateKeyPairSync,createHash,sign}=await import('node:crypto')
  const {join}=await import('node:path')
  const {tmpdir}=await import('node:os')
  const {promisify}=await import('node:util')
  const run=promisify(execFile)
  const dir=await mkdtemp(join(tmpdir(),'td-su-'))
  const socket=join(dir,'agent'), file=join(dir,'key.pub'), input=join(dir,'challenge')
  const user=generateKeyPairSync('ed25519'), kind='sk-ssh-ed25519@openssh.com',rp='ssh:fixture'
  const blob=Buffer.concat([field(kind),field(Buffer.from(user.publicKey.export({format:'jwk'}).x!,'base64url')),field(rp)])
  const publicKey=kind+' '+blob.toString('base64')
  const namespace=sudoNamespace(Buffer.from('fixture-host'),'test')
  const hash=(data:string|Buffer)=>createHash('sha256').update(data).digest()
  const remote=vi.fn(async(data:Buffer)=>{
    const flags=Buffer.from([5,0,0,0,1])
    return Buffer.concat([sign(null,Buffer.concat([hash(rp),flags,hash(data)]),user.privateKey),flags])
  })
  const agent=new SudoAgent({publicKey,sign:vi.fn()},()=>namespace,()=>{},remote)
  const server=createServer(s=>agent.stream((error,stream)=>{
    if(error||!stream)return s.destroy()
    s.pipe(stream).pipe(s)
  }))
  try{
    await new Promise<void>((resolve,reject)=>server.once('error',reject).listen(socket,resolve))
    await writeFile(file,publicKey+'\n')
    await writeFile(input,'challenge')
    await writeFile(join(dir,'allowed'),'test '+publicKey+'\n')
    await run('ssh-keygen',['-q','-Y','sign','-n',namespace,'-f',file,input],{timeout:4000,env:{...process.env,SSH_AUTH_SOCK:socket,SSH_ASKPASS_REQUIRE:'never'}})
    expect(remote).toHaveBeenCalledOnce()
    const result=await new Promise<number|null>(resolve=>{
      const child=execFile('ssh-keygen',['-q','-Y','verify','-n',namespace,'-f',join(dir,'allowed'),'-I','test','-s',input+'.sig'])
      child.on('exit',resolve)
      child.stdin!.end('challenge')
    })
    expect(result).toBe(0)
    // Exercise the server's portable SK length and user-presence checks on
    // real ssh-keygen output, without installing PAM or requiring root.
    const armor=await readFile(input+'.sig','utf8')
    const packet=Buffer.from(armor.split('\n').slice(1,-2).join(''),'base64')
    const check=verifier.slice(verifier.indexOf('    length_at()'),verifier.lastIndexOf('  fi\ndone'))
    async function checkBlob(bytes:Buffer) {
      await writeFile(join(dir,'blob'),bytes)
      return run('/bin/sh',['-ec','tmp=$1\n'+check,'sh',dir])
    }
    await checkBlob(packet)
    await expect(checkBlob(packet.subarray(0,12))).rejects.toThrow()
    await expect(checkBlob(Buffer.concat([packet,Buffer.from([0])]))).rejects.toThrow()
    packet[packet.length-5]=4
    await expect(checkBlob(packet)).rejects.toThrow()
  }finally{
    server.close()
    agent.close()
    await rm(dir,{recursive:true,force:true})
  }
})
