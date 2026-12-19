import { describe, expect, it, vi } from 'vitest'
import { AgentProtocol } from 'ssh2'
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
