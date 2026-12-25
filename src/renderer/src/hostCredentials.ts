import { computed, onScopeDispose, ref, watch, type Ref } from 'vue'
import type { Host } from '../../shared/model'
import { credentialMethod, isHostAuthMethod, type HostAuthMethod, isFidoReference, type CredentialMeta, type VaultApi } from '../../shared/vault'

const identity=(host:Host)=>JSON.stringify([host.id,host.address.trim().toLowerCase(),Number(host.port),host.username.trim(),host.auth,host.protocol||'ssh',host.domain||''])
export function useHostCredentials(draft:Host,open:Ref<boolean>,api:VaultApi|undefined=window.termdesk?.vault){
 const items=ref<CredentialMeta[]>([]),available=ref(false),loading=ref(false),error=ref(''),choice=ref(''),currentId=ref('')
 const alternates=ref<string[]>([]), initialized=ref(false)
 const method=ref<HostAuthMethod>('password')
 const matchingItems=computed(()=>items.value.filter(item=>credentialMethod(item)===method.value))
 let lastWrite:string[]|undefined
 let original:Host|undefined,changed=false,revision=0,applying=false,bindingsLoaded=false
 const message=(value:unknown)=>value instanceof Error?value.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'无法读取已保存凭据'
 function reset(){lastWrite=undefined;alternates.value=[];revision++;initialized.value=false;items.value=[];available.value=false;loading.value=false;error.value='';choice.value='';currentId.value='';original=undefined;changed=false;bindingsLoaded=false}
 async function refresh(){
  const version=++revision,host=original,current=()=>open.value&&version===revision
  loading.value=true;error.value=''
  try{
   if(!api){if(current())available.value=false;return}
   const secure=await api.available();if(!current())return
   available.value=secure;if(!secure){items.value=[];return}
   const [list,bound]=await Promise.all([api.list(true),host?api.forHost(host):Promise.resolve(null)])
   if(!current())return
   items.value=list.map(item=>bound&&item.id===bound.id?bound:item);currentId.value=bound?.id||'';bindingsLoaded=true
   if(!changed){
    const matches=bound&&bound.kind===draft.auth&&(draft.protocol!=='rdp'||bound.kind==='password')&&host&&identity(draft)===identity(host)&&list.some(item=>item.id===bound.id)
    if(matches)method.value=credentialMethod(bound)
    choice.value=matches?bound.id:''
    alternates.value=matches&&method.value==='fido'?[...bound.alternates??[]]:[]
    if(bound&&!matches)changed=true
   }
  }catch(value){if(current()){error.value=message(value);available.value=false}}
  finally{if(current()){loading.value=false;initialized.value=true}}
 }
 function begin(host?:Host){reset();method.value=draft.auth;original=host?{...host,tags:[...host.tags]}:undefined;if(draft.protocol!=='serial')void refresh()}
 function setMethod(value:string){
  if(value===method.value||!isHostAuthMethod(value))return
  choose('')
  method.value=value
  draft.auth=value==='password'?'password':'key'
 }
 function choose(id:string,others:string[]=[]){
  const item=matchingItems.value.find(value=>value.id===id)
  if(id&&(!available.value||!item||draft.protocol==='rdp'&&item.kind!=='password'))return
  changed=true;applying=true
  if(item){if(item.username)draft.username=item.username;draft.auth=item.kind==='key'?'key':'password'}
  alternates.value=item&&method.value==='fido'?[...others]:[]
  choice.value=id;applying=false
 }
 watch(()=>[draft.address,draft.port,draft.username,draft.auth,draft.protocol,draft.domain],()=>{
  if(applying||!choice.value)return
  const item=items.value.find(value=>value.id===choice.value)
  if(!item||draft.auth!==(item.kind==='key'?'key':'password')||item.username&&draft.username.trim()!==item.username||!changed&&original&&identity(draft)!==identity(original)){choice.value='';alternates.value=[];changed=true}
 },{flush:'sync'})
 function validate(host:Host){
  if(loading.value)throw new Error('正在读取凭据，请稍后保存')
  if(!choice.value){
   if(method.value==='fido')throw new Error('请选择已登记的 YubiKey FIDO2 凭据')
   return
  }
  if(host.id.startsWith('demo-'))throw new Error('演示主机不能使用已保存凭据，请新建真实主机')
  const item=items.value.find(value=>value.id===choice.value)
  if(!available.value||!item||credentialMethod(item)!==method.value)throw new Error('所选凭据暂不可用，请重试或选择连接时输入')
  if(alternates.value.length){
   const fingerprints=new Set([item.fingerprint])
   for(const id of alternates.value){
    const other=items.value.find(key=>key.id===id)
    if(!isFidoReference(item.id)||other?.kind!=='key'||!isFidoReference(id)||
       other.fingerprint&&fingerprints.has(other.fingerprint))
      throw new Error('所选密钥不可用或公钥重复，请重新选择')
    fingerprints.add(other.fingerprint)
   }
  }
  if(host.auth!==(item.kind==='key'?'key':'password')||item.username&&item.username!==host.username)throw new Error('账号或认证方式与所选凭据不匹配，请重新选择')
 }
 async function apply(host:Host){
  validate(host)
  if(!api||!choice.value&&!changed)return false
  const id=choice.value
  const needsUsername=Boolean(id&&!isFidoReference(id)&&items.value.some(item=>item.id===id&&!item.username))
  if(!needsUsername&&!changed&&original&&identity(host)===identity(original)&&id===currentId.value)return false
  const hasBinding=items.value.some(item=>item.hosts.some(value=>value.id===host.id))
  if(!id&&!currentId.value&&!hasBinding&&(bindingsLoaded||!original))return false
  const previous=items.value.find(item=>item.hosts.some(value=>value.id===host.id&&value.primary!==false))
  const expected=lastWrite??(previous?.alternates ? [previous.id,...previous.alternates] : previous?.id??null)
  if(id&&host.auth==='key')await api.bind(host,id,expected,[...alternates.value])
  else await api.bind(host,id||null,expected)
  // The write succeeded even if the verification read fails. Compare against it on retry.
  lastWrite=id?[id,...alternates.value]:[]
  currentId.value=id
  if(id){
   const bound=await api.forHost(host);if(bound?.id!==id||JSON.stringify(bound.alternates??[])!==JSON.stringify(alternates.value))throw new Error('所选凭据尚未关联，请重新保存或选择连接时输入')
   if(needsUsername){
    const list=await api.list(true),recorded=list.find(item=>item.id===id)
    if(!recorded?.username)throw new Error('凭据账号尚未保存，请重试')
    if(recorded.username!==host.username)throw new Error('凭据账号已变更，请重新选择')
    items.value=list.map(item=>item.id===bound.id?bound:item)
   }else items.value=items.value.map(item=>item.id===bound.id?bound:item)
  }
  else if((await api.list(true)).some(item=>item.hosts.some(value=>value.id===host.id)))throw new Error('原凭据关联尚未解除，请重新保存')
  original={...host,tags:[...host.tags]};changed=false
  return true
 }
 watch(open,value=>{if(!value)reset()})
 onScopeDispose(reset)
 return{method,setMethod,alternates,matchingItems,available,loading,initialized,error,choice,begin,refresh,choose,validate,apply}
}
