import { describe, expect, it } from 'vitest'
import { sudoChallenge, sudoNamespace } from '../src/main/sudoAgent'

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
  it('rejects different hosts, accounts, formats and signature purposes', () => {
    for(const data of [
      request(sudoNamespace(hostKey,'root')),request(sudoNamespace(Buffer.from('another host'),'devops')),
      request('file'),request(namespace,Buffer.alloc(32)),request(namespace,Buffer.alloc(64),'unused'),
      Buffer.concat([request(namespace),Buffer.from([0])]),Buffer.from('ssh-userauth')
    ]) expect(sudoChallenge(data,namespace)).toBe(false)
  })
})
