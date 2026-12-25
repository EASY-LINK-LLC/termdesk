import {createHash} from 'node:crypto'
import ssh2 from 'ssh2'
import type {LocalLogin} from './localLogin'
import type {TeamTicket} from './gateway'

// A gateway never supplies arbitrary bytes for a private-key operation.
// The desktop reconstructs the domain-separated request from this ticket.
export function credentialProof(ticket:TeamTicket,nonce:string,key:Buffer){
  const challenge=Buffer.from(nonce,'base64')
  if(challenge.length!==32||challenge.toString('base64')!==nonce)throw Error('凭据服务挑战无效')
  const digest=createHash('sha256').update(ticket.ticket).digest('hex')
  const raw=Buffer.from(['OpsDesk/Credential/v1',ticket.session_id,ticket.gateway_id,digest,nonce,''].join('\n'))
  const device=ssh2.utils.parseKey(key)
  if(device instanceof Error||device.type!=='ssh-ed25519'||!device.isPrivateKey())throw Error('本次登录密钥无效')
  const signature=device.sign(raw)
  if(!Buffer.isBuffer(signature)||signature.length!==64)throw Error('凭据服务持钥验证失败')
  return signature.toString('base64')+'\n'
}

export function proveCredential(ssh:ssh2.Client,ticket:TeamTicket,key:Buffer,local?:LocalLogin){
  return new Promise<void>((resolve,reject)=>{
    let pending=false,failed=false
    const rejectProof=()=>{failed=true;reject(Error('凭据服务未确认本次连接'))}
    ssh.subsys('opsdesk-proof-v1',(error,stream)=>{
      if(error||!stream)return rejectProof()
      let answered=false,line=''
      stream.on('error',rejectProof)
      stream.once('close',rejectProof)
      stream.on('data',async(chunk:Buffer)=>{
        if(failed||pending)return rejectProof()
        line+=chunk.toString('latin1')
        if(line.length>(answered&&local?16384:45)||line.indexOf('\n')>=0&&!line.endsWith('\n'))return rejectProof()
        if(!line.endsWith('\n'))return
        if(answered){
          if(line!=='ok\n'){
            if(!local||Date.parse(ticket.expires_at)<=Date.now())return rejectProof()
            try{
              pending=true
              const reply=await local.reply(line)
              if(failed||stream.destroyed||Date.parse(ticket.expires_at)<=Date.now())return rejectProof()
              pending=false
              line=''
              stream.write(reply+'\n')
            }catch{rejectProof()}
            return
          }
          if(local&&!local.complete())return rejectProof()
          stream.end()
          resolve()
          return
        }
        try{
          const reply=credentialProof(ticket,line.slice(0,-1),key)
          line=''
          answered=true
          stream.write(reply)
        }catch{rejectProof()}
      })
    })
  })
}
