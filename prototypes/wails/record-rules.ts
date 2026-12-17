// Reuse the desktop stores, including their conflict and binding rules.
// The only database is the current encrypted Go snapshot. Changes are
// staged until the entire method succeeds and then committed atomically.
import {Vault} from '../../src/main/vault'
import {Snippets} from '../../src/main/snippets'
import {HostSystems} from '../../src/main/hostSystems'
import {parseHostSystem} from '../../src/shared/hostSystem'
import {parseWorkspace} from '../../src/shared/model'
import {takeVaultPrivateKey} from '../../src/main/vaultInput'
import {isFidoReference} from '../../src/shared/vault'

export async function recordRules(raw:string){
 const {channel,args,missing}=JSON.parse(raw)
 for(const index of missing)args[index]=undefined
 const changes=Object.create(null)
 const db={
  read:(name:string)=>changes[name]??readDocument(name)??undefined,
  write:(name:string,value:string)=>{changes[name]=value},
  writeDocuments:(entries:Array<[string,string]>)=>{for(const [name,value] of entries)changes[name]=value},
  // These callbacks are installed only after a fresh approval in records.go.
  readCredentialForExport:(_,select)=>select(readApproved('credentials-v1.json')??undefined),
  readForRootExport:select=>select(name=>readApproved(name)??undefined),
  assertUnlocked(){},
  status:()=>({locked:false})
 }
 const vault=new Vault('',null,db)
 const snippets=new Snippets('',null,db)
 const [a,b,c,d]=args
 const host=h=>parseWorkspace({version:1,hosts:[h],groups:h?.group?[h.group]:[],theme:'dark',demo:false}).hosts[0]
 const files={get(token:string){
    const bytes=takeFile(token)
    return bytes?Buffer.from(bytes,'base64'):undefined
 },delete(){}}
 function fields(input,create){
  if(!input||typeof input!=='object'||(create&&!['key','password'].includes(input.kind)))throw Error('凭据类型无效')
  if(create&&input.kind==='password'&&(input.privateKey!==undefined||input.keyToken!==undefined&&input.keyToken!==''))throw Error('密码凭据不能导入私钥')
  const key=takeVaultPrivateKey(input,files,create&&input.kind==='key')
  try{
   const {name,username,password,passphrase,expectedRevision,kind}=input
   return {name,username,password,passphrase,expectedRevision,kind,privateKey:key?.toString()}
  }finally{key?.fill(0)}
 }
 async function run(){
  switch(channel){
  case 'snippets:list':return snippets.list()
  case 'snippets:save':return snippets.save(a)
  case 'snippets:remove':return snippets.remove(a,b)
  case 'vault:save':return vault.save(fields(a,true))
  case 'vault:update':return vault.update(a,fields(b,false))
  case 'vault:generate':return vault.generate(a,b,c)
  case 'vault:rename':return vault.rename(a,b)
  case 'vault:public':return vault.publicKey(a)
  case 'vault:list':return vault.list(a===true)
  case 'vault:yubikey-hosts':return vault.yubiKeyHostIds(JSON.parse(db.read('workspace-v1.json')||'{"hosts":[]}').hosts)
  case 'vault:host':return vault.forHost(host(a))
  case 'vault:bind':return vault.bind(host(a),b,c,d)
  case 'vault:unbind':return vault.unbind(a,b)
  case 'vault:remove':return vault.remove(a,b)
  // These operations can only be selected inside the Go service.
  case 'exportApproved':return vault.exportCredential(a,b,'')
  case 'rootApproved':{
   const host=JSON.parse(db.read('workspace-v1.json')||'{"hosts":[]}').hosts.find(h=>h.id===a)
   return vault.rootPasswordForExport(host)
  }
  case 'removeHardware':return vault.removeHardware(a)
  case 'resolveLogin':{
   if(b.credentialId!==undefined){
    if(!isFidoReference(b.credentialId)&&!(typeof b.credentialId==='string'&&/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(b.credentialId)))throw Error('凭据引用无效')
    if(b.useSaved||b.remember||[b.password,b.passphrase,b.keyToken].some(v=>v!==undefined))throw Error('所选凭据不能与其他认证信息或保存选项同时使用')
    return vault.resolveCredential(a,b.credentialId)
   }
   if(b.useSaved)return vault.resolve(a)
   const input=a.auth==='key'?{privateKey:takeVaultPrivateKey({keyToken:b.keyToken},files,true)?.toString(),passphrase:b.passphrase}:{password:b.password}
   if(b.remember)await vault.remember(a,input)
   return input
  }
  case 'detectHost':{
   const sep='\n__TERMDESK_UNAME__\n', start=b.lastIndexOf(sep)
   if(start<0)return
   const system=parseHostSystem(b.slice(0,start),b.slice(start+sep.length))
   if(!system)return
   const systems=new HostSystems('',()=>{},db)
   await systems.remember(a,system)
   return system
  }
  }
  throw Error('请求无效')
 }
 try{return JSON.stringify({value:await run(),changes})}
 catch(error){
  // Only forward the stores' fixed validation strings, never engine or
  // parser exceptions that can contain input, file contents or credentials.
  const message=error?.constructor===Error&&/^[\u3400-\u9fff][\u3400-\u9fffA-Za-z0-9 ·，。：；（）、「」–.\-]{0,126}$/.test(error.message)?error.message:'数据格式无效或不符合当前操作规则'
  return JSON.stringify({error:message})
 }
}
