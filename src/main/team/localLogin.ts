import {createPrivateKey,sign} from 'node:crypto'
import ssh2 from 'ssh2'
import type {TeamGrant} from '../../shared/team'

export type HardwareLogin={publicKey:string;sign:(data:Buffer)=>Promise<Buffer>}
type Material={password?:string;privateKey?:string;passphrase?:string;hardware?:HardwareLogin}

function positiveInteger(value:Buffer){
  while(value.length>1&&value[0]===0)value=value.subarray(1)
  if(value[0]&128)value=Buffer.concat([Buffer.from([0]),value])
  const length=Buffer.alloc(4)
  length.writeUInt32BE(value.length)
  return Buffer.concat([length,value])
}

// Only sign the SSH userauth request for this account and public key. Never
// expose a generic signing operation to a gateway, the renderer or the API.
function loginData(publicKey:Buffer,user:string,algorithm:string,encoded:string){
  const invalid=()=>{throw Error('无效的 SSH 登录请求')}
  const data=Buffer.from(encoded,'base64')
  let at=0
  function field(){
    const length=data.readUInt32BE(at)
    at+=4
    if(length>data.length-at)invalid()
    at+=length
    return data.subarray(at-length,at)
  }
  if(![20,32,48,64].includes(field().length)||data[at++]!==50||
    !field().equals(Buffer.from(user))||!field().equals(Buffer.from('ssh-connection'))||
    !field().equals(Buffer.from('publickey'))||data[at++]!==1||!field().equals(Buffer.from(algorithm))||
    !field().equals(publicKey)||at!==data.length)invalid()
  return data
}

function signLogin(key:ssh2.ParsedKey,user:string,algorithm:string,encoded:string){
  if(key.type==='ssh-rsa'?!['rsa-sha2-512','rsa-sha2-256'].includes(algorithm):key.type!==algorithm)throw Error('无效的 SSH 登录请求')
  const data=loginData(key.getPublicSSH(),user,algorithm,encoded)
  const hash=algorithm==='ssh-ed25519'?null:algorithm.endsWith('384')?'sha384':
    algorithm.endsWith('512')||algorithm.endsWith('521')?'sha512':'sha256'
  const signature=sign(hash,data,{key:createPrivateKey(key.getPrivatePEM()),dsaEncoding:'ieee-p1363'})
  if(!algorithm.startsWith('ecdsa-'))return signature
  const half=signature.length/2
  return Buffer.concat([positiveInteger(signature.subarray(0,half)),positiveInteger(signature.subarray(half))])
}

export function prepareLocal(grant:TeamGrant,session:string,input:Material){
  const target=grant.local
  if(!target||!target.address||!target.port||!target.host_key||grant.action==='ssh.exec')
    throw Error('缺少目标身份信息，请刷新授权后重试')
  let key:ssh2.ParsedKey|undefined
  let password=input.password
  let hardware=input.hardware
  const [algorithm,blob]=hardware?.publicKey.split(' ')??[]
  if(hardware){
    if(grant.action==='rdp.connect'||password!==undefined||input.privateKey!==undefined||input.passphrase!==undefined||
       !blob||!['sk-ssh-ed25519@openssh.com','sk-ecdsa-sha2-nistp256@openssh.com'].includes(algorithm))
      throw Error('本次连接无法使用该 YubiKey 密钥')
  }else if(input.privateKey!==undefined){
    if(password!==undefined||grant.action==='rdp.connect'||typeof input.privateKey!=='string'||input.privateKey.length>1048576||
       input.passphrase!==undefined&&(typeof input.passphrase!=='string'||input.passphrase.length>8192))throw Error('本次连接无法使用该密钥')
    const parsed=ssh2.utils.parseKey(input.privateKey,input.passphrase||undefined)
    if(parsed instanceof Error||Array.isArray(parsed)||!parsed.isPrivateKey()||
       !['ssh-rsa','ssh-ed25519','ecdsa-sha2-nistp256','ecdsa-sha2-nistp384','ecdsa-sha2-nistp521'].includes(parsed.type))
      throw Error('请检查 SSH 私钥格式和口令')
    key=parsed
  }else if(typeof password!=='string'||!password||Buffer.byteLength(password)>512||/[\0\r\n]/.test(password))
    throw Error('请输入有效的目标账号密码')
  let sent=false,completed=false
  const expected={...target,grant_id:grant.grant_id,account_id:grant.account_id,asset_id:grant.asset_id,
    username:grant.username,action:grant.action,session_id:session}
  return {
    hardware:!!hardware,
    reply(line:string){
      const request=JSON.parse(line)
      if(!sent){
        sent=true
        if(!Object.entries(expected).every(([k,v])=>request[k]===v))throw Error('连接目标与授权不符')
        if(hardware)return JSON.stringify({public_key:blob})
        if(key)return JSON.stringify({public_key:key.getPublicSSH().toString('base64')})
        const data=JSON.stringify({password})
        completed=true
        password=undefined
        return data
      }
      if(typeof request.algorithm!=='string'||typeof request.data!=='string')throw Error('无效的签名请求')
      if(hardware){
        const once=hardware
        hardware=undefined
        if(request.algorithm!==algorithm)throw Error('无效的 YubiKey 签名算法')
        const data=loginData(Buffer.from(blob,'base64'),grant.username,algorithm,request.data)
        return once.sign(data).then(signature=>{
          completed=true
          return JSON.stringify({signature:signature.toString('base64')})
        })
      }
      if(!key)throw Error('无效的签名请求')
      const once=key
      key=undefined
      const signature=signLogin(once,grant.username,request.algorithm,request.data)
      completed=true
      return JSON.stringify({signature:signature.toString('base64')})
    },
    complete(){return completed},
    clear(){password=undefined;key=undefined;hardware=undefined}
  }
}
export type LocalLogin=ReturnType<typeof prepareLocal>
