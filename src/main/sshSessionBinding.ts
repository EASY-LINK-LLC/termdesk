import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import ssh2 from 'ssh2'

// Use the same SSH signature conversion as ssh2's key exchange.
const {sigSSHToASN1}=createRequire(import.meta.url)('ssh2/lib/protocol/utils.js') as {
  sigSSHToASN1:(signature:Buffer,algorithm:string)=>Buffer|undefined
}
function requireField(ok:unknown):asserts ok {
  if(!ok)throw new Error('SSH 会话或目标主机身份无法验证')
}
function reader(packet:Buffer){
  let offset=0
  const field=(max=4096)=>{
    requireField(offset+4<=packet.length)
    const size=packet.readUInt32BE(offset)
    offset+=4
    requireField(size>0 && size<=max && offset+size<=packet.length)
    const value=packet.subarray(offset,offset+size)
    offset+=size
    return value
  }
  return {
    field,
    expect:(value:string|Buffer)=>requireField(field().equals(Buffer.from(value))),
    byte:(value:number)=>requireField(packet[offset++]===value),
    end:()=>requireField(offset===packet.length)
  }
}
export function sshFingerprint(key:Buffer){
  return 'SHA256:'+createHash('sha256').update(key).digest('base64').replace(/=+$/,'')
}

// An agent binding proves a host key, not a remote-supplied DNS name or port.
export function matchingEndpoint(document:string|null|undefined,fingerprint:string){
  const known=JSON.parse(document??'{}')
  const matches=Object.keys(known).filter(endpoint=>known[endpoint]===fingerprint)
  if(matches.length===1 && /^\[[a-zA-Z0-9_.:-]{1,253}\]:[0-9]{1,5}$/.test(matches[0]))return matches[0]
}

// The outer connection is fixed by TermDesk. Accept one final destination
// binding per agent stream, never another forwarding hop.
export function verifySessionBinding(packet:Buffer){
  const wire=reader(packet)
  wire.expect('session-bind@openssh.com')
  const hostKey=Buffer.from(wire.field())
  const session=Buffer.from(wire.field(64))
  requireField([32,48,64].includes(session.length))
  const proof=reader(wire.field())
  wire.byte(0)
  wire.end()
  const algorithm=proof.field(64).toString('latin1')
  requireField(/^(ssh-ed25519|ecdsa-sha2-nistp256|rsa-sha2-(256|512))$/.test(algorithm))
  const signature=sigSSHToASN1(proof.field(2048),algorithm)
  proof.end()
  const rsa=algorithm.startsWith('rsa-')
  const key=ssh2.utils.parseKey(hostKey)
  requireField(signature && !(key instanceof Error) && !Array.isArray(key) &&
    key.type===(rsa?'ssh-rsa':algorithm) && key.getPublicSSH().equals(hostKey))
  requireField(key.verify(session,signature,rsa?(algorithm==='rsa-sha2-256'?'sha256':'sha512'):undefined)===true)
  return {session,hostKey,fingerprint:sshFingerprint(hostKey)}
}
export type SessionBinding=ReturnType<typeof verifySessionBinding>

export function verifyForwardedLogin(data:Buffer,binding:SessionBinding,algorithm:string,key:Buffer){
  const wire=reader(data)
  wire.expect(binding.session)
  wire.byte(50) // SSH_MSG_USERAUTH_REQUEST
  const user=wire.field(256)
  const username=user.toString()
  requireField(Buffer.from(username).equals(user) && !/[\p{C}\p{Z}@]/u.test(username))
  wire.expect('ssh-connection')
  wire.expect('publickey-hostbound-v00@openssh.com')
  wire.byte(1)
  wire.expect(algorithm)
  wire.expect(key)
  wire.expect(binding.hostKey)
  wire.end()
  return username
}
