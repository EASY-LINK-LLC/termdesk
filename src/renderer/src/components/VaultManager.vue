<script setup lang="ts">
import { computed, nextTick, onMounted, ref, watch, onDeactivated, onBeforeUnmount } from 'vue'
import { ChevronDown, Info, Server, Fingerprint, MonitorCheck, CreditCard, KeyRound, LockKeyhole, Plus, Upload, Download, Copy, Pencil, Trash2, ShieldCheck, Search, X, LayoutGrid, List, RotateCw } from '@lucide/vue'
import { PopoverArrow, PopoverClose, PopoverContent, PopoverPortal, PopoverRoot, PopoverTrigger } from 'reka-ui'
import type { Host } from '../../../shared/model'
import CredentialExportDialog from './CredentialExportDialog.vue'
import { isPresentedKeyError } from '../../../shared/security'
import { fidoDisplayName, publicKeyName, remoteLoginLabels, type PublicKeyPreview, type RemoteLogin, type ResidentCredential } from '../../../shared/fido'
import { isFidoKey, isFidoReference, type CredentialMeta } from '../../../shared/vault'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import Textarea from './ui/Textarea.vue'
import Dialog from './ui/Dialog.vue'
import DropdownMenu from './ui/DropdownMenu.vue'
import Select from './ui/Select.vue'
import { notify } from '../tips'
import { shortcutLabel } from '../platform'
import { securityState } from '../security'
const props=defineProps<{revision?:number;hosts:Host[]}>()
const emit=defineEmits<{change:[]}>()
const api=window.termdesk?.vault
const supported=typeof api?.update==='function',restartMessage='请重启 TermDesk 调试模式以启用凭据编辑'
const items=ref<CredentialMeta[]>([]),available=ref(false),loading=ref(true),busy=ref(false),query=ref('')
const layout=ref<'grid'|'list'>('grid'),kind=ref<'all'|'key'|'password'|'fido2'>('all'),sortOrder=ref('name-asc'),searchOpen=ref(false),refreshing=ref(false),chosen=ref('')
const pageElement=ref<HTMLElement>(),searchBox=ref<HTMLElement>()
const menuId=ref(''),menuTarget=ref(''),menuOutside=ref(false),skipMenuFocus=ref(false)
const cards=new Map<string,HTMLElement>()
let editorTarget=''
const kindOptions=[{value:'all',label:'全部类型'},{value:'password',label:'仅密码'},{value:'fido2',label:'仅 YubiKey'},{value:'key',label:'仅密钥'}]
const sortOptions=[{value:'name-asc',label:'名称 A → Z'},{value:'name-desc',label:'名称 Z → A'}]
type HardwareCard = ResidentCredential & Pick<CredentialMeta,'hosts'>
type ReceivedCard = PublicKeyPreview & {source:'rdp';id:string;name:string;username:string;hosts:[]}
type Card = CredentialMeta | HardwareCard | ReceivedCard
const isReceived=(item:Card):item is ReceivedCard=>'source' in item && item.source==='rdp'
const isHardwareCard=(item:Card):item is HardwareCard|ReceivedCard=>'application' in item
const isPasswordCard=(item:Card):item is CredentialMeta & {kind:'password'}=>'kind' in item && item.kind==='password'
const missingKey='请重新读取 YubiKey 以获取公钥'
function canCopyPublicKey(item:Card){
 return !disposed&&!securityState.locked&&!busy.value&&!loading.value&&available.value&&
  (isHardwareCard(item)?Boolean(item.publicKey):item.kind==='key'&&typeof api?.publicKey==='function')
}
function contextItems(item:Card){
 const disabled=busy.value||loading.value||!available.value
 const password=isPasswordCard(item)
 return [
  {id:'open',label:password?'编辑凭据':'查看详情',icon:password?Pencil:Info,disabled},
  {id:'hosts',label:'查看关联主机',icon:Server,disabled},
  ...(!password?[{id:'copy-public-key',label:'复制公钥',icon:Copy,disabled:!canCopyPublicKey(item),reason:isHardwareCard(item)&&!item.publicKey?missingKey:'当前无法复制公钥'}]:[]),
  ...(sectionKind(item)!=='fido2'?[{id:'export',label:password?'导出密码…':'导出私钥…',icon:Download,disabled:disabled||Boolean(exportItem.value)||!api?.exportCredential}]:[]),
  {id:'remove',label:sectionKind(item)==='fido2'?'从 TermDesk 移除':'删除凭据',icon:Trash2,danger:true,disabled},
 ]
}
const exportItem=ref<CredentialMeta>()
const modal=ref(false),mode=ref<'password'|'import'|'generate'|'edit'>('password'),name=ref(''),username=ref(''),password=ref(''),passphrase=ref(''),keyName=ref(''),selected=ref<CredentialMeta|null>(null)
const keySource=ref<'file'|'content'>('file'),privateKey=ref('')
let keyToken='',disposed=false,refreshRevision=0,formRevision=0
const label=(item:Card)=>item.name.trim()||item.username||(isHardwareCard(item)?item.application:'未命名凭据')
function sectionKind(item:Card){
 return isHardwareCard(item)||isFidoKey(item) ? 'fido2' : item.kind
}
function fidoSubtitle(username?:string){
 const account=username?.trim()
 return account ? `FIDO2 · ${account}` : 'FIDO2'
}
function typeLabel(item:Card){
 if(isHardwareCard(item)&&!isReceived(item)&&item.publicKey&&sharedKeys.value.has(item.publicKey)){
  const route=item.remote?remoteLoginLabels[item.remote]:'本机'
  return fidoSubtitle(item.username)+' · '+route
 }
 if(isHardwareCard(item)||isFidoKey(item))return fidoSubtitle(item.username)
 if(item.kind==='password')return '密码'
 return ({'ssh-rsa':'RSA','ssh-ed25519':'Ed25519','ssh-dss':'DSA'} as Record<string,string>)[item.algorithm||''] || (item.algorithm?.startsWith('ecdsa-')?'ECDSA':item.algorithm||'SSH 密钥')
}
const nameOrder=new Intl.Collator('zh-CN',{numeric:true,sensitivity:'base'})
const hasFilters=computed(()=>Boolean(query.value.trim())||kind.value!=='all')
const savedFido=ref<HardwareCard[]>([])
const sharedKeys=computed(()=>{
 const local=new Set(savedFido.value.filter(k=>!k.remote).map(k=>k.publicKey))
 return new Set(savedFido.value.filter(k=>k.remote&&local.has(k.publicKey)).map(k=>k.publicKey))
})
const receivedKeys=defineModel<PublicKeyPreview[]>('receivedKeys',{default:()=>[]})
const receivedCards=computed<ReceivedCard[]>(()=>receivedKeys.value.map(key=>({
 ...key,source:'rdp',id:'rdp-public:'+key.fingerprint,name:key.name??publicKeyName(key.application),username:key.username||'',hosts:[]
})))
const library=computed<Card[]>(()=>[...items.value,...savedFido.value,...receivedCards.value])
const fidoAction=ref<'read'|'create'>()
watch([()=>securityState.locked,()=>securityState.lockEpoch],()=>{receivedKeys.value=[]},{flush:'sync'})
const fidoAvailable=Boolean(window.termdesk?.fido)
const localActions = [
 {id:'password',label:'新增密码',icon:LockKeyhole,run:()=>open('password')},
 {id:'import',label:'导入私钥',icon:Upload,run:()=>open('import')},
 {id:'generate',label:'生成密钥',icon:Plus,run:()=>open('generate')},
]
async function manageFido(action:'read'|'create'){
 if(fidoAction.value||!window.termdesk?.fido||securityState.locked)return
 const epoch=securityState.lockEpoch
 fidoAction.value=action
 try{
  const result=await window.termdesk.fido.manage(action)
  if(disposed||securityState.locked||securityState.lockEpoch!==epoch)return
  if(result){
   const {savedIds,previews}=result
   receivedKeys.value=previews
   if(kind.value!=='all')kind.value='fido2'
   query.value=''
   if(!await refresh()||securityState.locked||securityState.lockEpoch!==epoch)return
   if(savedIds.length)emit('change')
   await nextTick()
   if(disposed||securityState.locked||securityState.lockEpoch!==epoch)return
   const first=filtered.value.find(item=>savedIds.includes(item.id)||isReceived(item))
   if(first)cards.get(first.id)?.scrollIntoView({block:'nearest'})
   if(previews.length){
    const saved=savedIds.length?`已保存 ${savedIds.length} 条登录凭据，`:''
    notify(`${saved}${previews.length} 条缺少有效账号或摘要，仅可查看公钥`,'info')
   }else notify(`已自动保存 ${savedIds.length} 条登录凭据`)
  }else await refresh()
 }catch(error){
  if(!disposed&&!securityState.locked&&!isPresentedKeyError(error))notify(message(error),'error')
 }finally{fidoAction.value=undefined}
}
const hardwareActions = [
 {id:'read',label:'读取钥匙',icon:Fingerprint,run:()=>manageFido('read')},
 {id:'create',label:'新增 FIDO2',icon:Plus,run:()=>manageFido('create')},
]
const createGroups = computed(() => {
 const disabled = busy.value || !available.value || loading.value
 const groups = [{label:'本地凭据',items:localActions,disabled:disabled || !supported}]
 if (fidoAvailable) groups.push({label:'YubiKey',items:hardwareActions,disabled})
 return groups
})
const filtered=computed(()=>{
 const search=query.value.trim().toLowerCase()
 return library.value.filter(item=>{
  if(kind.value!=='all'&&sectionKind(item)!==kind.value)return false
  const fields=isHardwareCard(item)?[item.application,'YubiKey','FIDO2',isReceived(item)?item.fingerprint:'']:[item.fingerprint,item.algorithm]
  return [item.name,item.username,...fields].join(' ').toLowerCase().includes(search)
 }).sort((a,b)=>(sortOrder.value==='name-desc'?-1:1)*(nameOrder.compare(label(a),label(b))||a.id.localeCompare(b.id)))
})
const totalCount=computed(()=>library.value.length)
const filteredCount=computed(()=>filtered.value.length)
const sections=computed(()=>[
 {kind:'password',title:'密码'}, {kind:'fido2',title:'YubiKey'}, {kind:'key',title:'密钥'}
].map(section=>({...section,items:filtered.value.filter(item=>sectionKind(item)===section.kind)}))
 .filter(section=>!hasFilters.value||section.items.length||(section.kind==='fido2'&&kind.value==='fido2')))
watch([items,()=>securityState.locked],()=>{
 const target=exportItem.value
 if(target && (securityState.locked || !items.value.some(item=>item.id===target.id && item.revision===target.revision))) exportItem.value=undefined
},{flush:'sync'})
const detailId=ref('')
const detail=computed(()=>library.value.find(item=>item.id===detailId.value))
const remoteDetail=computed(()=>{
 const item=detail.value
 return item&&isHardwareCard(item)&&!isReceived(item)&&item.remote?item:undefined
})
const loginRoute=ref<RemoteLogin>('mac')
watch(detailId,()=>{loginRoute.value=remoteDetail.value?.remote??'mac'},{flush:'sync'})
const routeChanged=computed(()=>!!remoteDetail.value && remoteDetail.value.remote!==loginRoute.value)
async function finishDetail(){
 if(busy.value||disposed||securityState.locked)return
 const item=remoteDetail.value
 if(!item||!routeChanged.value){detailId.value='';return}
 const epoch=securityState.lockEpoch
 busy.value=true
 try{
  const nextId=await window.termdesk!.fido!.setLoginRoute(item.id,loginRoute.value)
  if(disposed||securityState.locked||securityState.lockEpoch!==epoch)return
  editorTarget=nextId
  chosen.value=nextId
  detailId.value=''
  if(await refresh()&&!securityState.locked&&securityState.lockEpoch===epoch){
   emit('change')
   notify('登录方式已更新')
  }
 }catch(e){if(!disposed&&!securityState.locked&&securityState.lockEpoch===epoch)notify(message(e),'error')}
 finally{busy.value=false}
}
const detailKey=ref('')
const detailKeyError=ref('')
function getPublicKey(item:Card){
 return isHardwareCard(item)?item.publicKey:api?.publicKey(item.id)
}
function activate(item:Card){
 if(busy.value||securityState.locked||!available.value)return
 if(isPasswordCard(item)){open('edit',item);return}
 editorTarget=item.id;chosen.value=item.id
 detailId.value=item.id
}
watch(detail,async (item,_previous,onCleanup)=>{
 detailKey.value='';detailKeyError.value=''
 if(!item){detailId.value='';return}
 let active=true
 onCleanup(()=>{active=false})
 try{
  const key=await getPublicKey(item)
  if(!active||securityState.locked)return
  detailKey.value=key||''
  if(!key)detailKeyError.value=isHardwareCard(item)?missingKey:'该记录没有公钥'
 }catch(e){if(active)detailKeyError.value=message(e)}
})
const storageStatus=computed(()=>loading.value?'正在检查本地安全存储…':available.value?'主密码加密存储已启用':'本地安全存储不可用，不能保存凭据')
function focusSearch(){searchOpen.value=true;void nextTick(()=>searchBox.value?.querySelector<HTMLInputElement>('input')?.focus())}
function clearSearch(){query.value='';focusSearch()}
function closeSearch(){query.value='';searchOpen.value=false;void nextTick(()=>pageElement.value?.querySelector<HTMLButtonElement>('.keychain-search-toggle')?.focus())}
function resetFilters(){query.value='';kind.value='all'}
function setKind(value:string){if(value==='all'||value==='key'||value==='password'||value==='fido2')kind.value=value}
function registerCard(id:string,value:unknown){if(value instanceof HTMLElement)cards.set(id,value);else cards.delete(id)}
function focusCard(id:string){const target=cards.get(id)||cards.get(sections.value.find(section=>section.items.length)?.items[0]?.id||'')||pageElement.value;target?.focus({preventScroll:true})}
function openMenu(id:string,value:boolean){if(value&&library.value.some(item=>item.id===id)){linkedId.value='';menuId.value=id;menuTarget.value=id;menuOutside.value=false;skipMenuFocus.value=false;chosen.value=id}else if(menuId.value===id)menuId.value=''}
function interactOutside(event:Event){if(!event.defaultPrevented)menuOutside.value=true}
function closeMenu(id:string,event:Event){if(event.defaultPrevented)return;event.preventDefault();if(id!==menuTarget.value||menuOutside.value||skipMenuFocus.value)return;void nextTick(()=>{if(!menuId.value&&id===menuTarget.value&&!menuOutside.value&&!skipMenuFocus.value&&!modal.value)focusCard(id)})}
function menuAction(id:string,action:string){
 const item=library.value.find(value=>value.id===id)
 if(id!==menuTarget.value||!item)return
 const entry=contextItems(item).find(value=>value.id===action)
 if(!entry||entry.disabled)return
 if(action==='hosts'){skipMenuFocus.value=true;toggleHosts(id,true)}
 else if(action==='open'){skipMenuFocus.value=true;void activate(item)}
 else if(action==='export'&&!isHardwareCard(item)&&!isFidoKey(item)){skipMenuFocus.value=true;editorTarget=item.id;exportItem.value=item}
 else if(action==='copy-public-key')void copyPublicKey(item)
 else if(action==='remove')void remove(item)
}
function restoreEditorFocus(event:Event){if(event.defaultPrevented||!editorTarget)return;event.preventDefault();const id=editorTarget;void nextTick(()=>{if(!modal.value)focusCard(id)})}
function shortcut(event:KeyboardEvent){if(!pageElement.value?.isConnected||event.defaultPrevented||modal.value||event.target instanceof Element&&event.target.closest('[role="dialog"]'))return;if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='f'){event.preventDefault();focusSearch()}}
async function reload(){if(loading.value||refreshing.value||busy.value)return;refreshing.value=true;try{await refresh()}finally{refreshing.value=false}}
function cardKey(event:KeyboardEvent,item:Card){if(event.target!==event.currentTarget||event.metaKey||event.ctrlKey||event.altKey)return;if(event.key==='Enter'||(isPasswordCard(item)&&event.key.toLowerCase()==='e')){event.preventDefault();if(!event.repeat)void activate(item)}else if(event.key===' '){event.preventDefault();chosen.value=item.id}}
const hostsById=computed(()=>new Map(props.hosts.map(host=>[host.id,host])))
const linkedId=ref('')
watch([layout,query,kind,sortOrder,modal,detailId,exportItem,()=>securityState.locked],()=>{linkedId.value=''})
function toggleHosts(id:string,open:boolean){
 if(open&&!securityState.locked&&pageElement.value?.isConnected){
  chosen.value=id
  linkedId.value=id
 }else if(linkedId.value===id)linkedId.value=''
}
const linkedHosts=computed(()=>{
 const item=library.value.find(entry=>entry.id===linkedId.value)
 const rows:{id:string;name:string;endpoint:string}[]=[]
 for(const binding of item?.hosts??[]){
  const host=hostsById.value.get(binding.id)
  if(!host||host.protocol==='serial'||host.address.toLowerCase()!==binding.address.toLowerCase())continue
  const address=host.address.includes(':')&&!host.address.startsWith('[')?'['+host.address+']':host.address
  rows.push({id:host.id,name:host.name,endpoint:address+':'+host.port})
 }
 return rows
})
const isPassword=computed(()=>mode.value==='password'||mode.value==='edit')
const isImport=computed(()=>mode.value==='import')
const hasImportKey=computed(()=>keySource.value==='file'?Boolean(keyName.value):Boolean(privateKey.value.trim()))
const accountChanged=computed(()=>mode.value==='edit'&&Boolean(selected.value?.hosts.length)&&username.value.trim()!==(selected.value?.username||''))
const titles={password:'新增密码',import:'导入私钥',generate:'生成 Ed25519 密钥',edit:'编辑凭据'}
function message(e:unknown){return e instanceof Error?e.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'凭据操作失败'}
function clearSecrets(){password.value='';passphrase.value='';keyToken='';keyName.value='';privateKey.value='';keySource.value='file'}
function setKeySource(value:'file'|'content'){if(busy.value||keySource.value===value)return;formRevision++;keySource.value=value}
async function refresh(){
 const revision=++refreshRevision
 try{
  const secure=Boolean(await api?.available())
  const [list,fido]=secure?await Promise.all([api!.list(true),window.termdesk?.fido?.list()??[]]):[[],[]]
  if(!disposed&&revision===refreshRevision){
   const hardware=new Map(list.filter(item=>isFidoReference(item.id)).map(item=>[item.id,item.hosts]))
   available.value=secure
   items.value=list.filter(item=>!isFidoReference(item.id))
   savedFido.value=fido.map(item=>({
    ...item,
    name:fidoDisplayName(item),
    hosts:hardware.get('fido:'+item.id)??[]
   }))
   if(secure&&!supported)notify(restartMessage,'info')
   return true
  }
 }
 catch(e){if(!disposed&&revision===refreshRevision)notify(message(e),'error')}
 finally{if(!disposed&&revision===refreshRevision)loading.value=false}
}
function open(value:typeof mode.value,item?:CredentialMeta){
 if(busy.value||loading.value||!available.value||!supported)return
 editorTarget=item?.id||''
 if(item)chosen.value=item.id
 formRevision++;mode.value=value;selected.value=item||null;name.value=item?.name||'';username.value=item?.username||'';clearSecrets();modal.value=true
}
async function choose(){
 if(busy.value||keySource.value!=='file')return
 const revision=formRevision
 try{const key=await window.termdesk?.ssh.chooseKey();if(key&&!disposed&&modal.value&&revision===formRevision){keyToken=key.token;keyName.value=key.name}}
 catch(e){if(!disposed&&modal.value&&revision===formRevision)notify(message(e),'error')}
}
async function save(){
 if(!api||busy.value||!modal.value)return
 if(!supported){notify(restartMessage,'error');return}
 if(!username.value.trim()){notify('请输入账号','error');return}
 if(mode.value==='import'&&!hasImportKey.value){notify('请选择私钥文件或填写私钥内容','error');return}
 const submittedKey=Boolean(isImport.value&&keySource.value==='file'&&keyToken)
 busy.value=true
 try{
  const identity={name:name.value.trim(),username:username.value.trim()}
  const keyInput=keySource.value==='file'?(keyToken?{keyToken}:{}):(privateKey.value.trim()?{privateKey:privateKey.value}:{})
  if(mode.value==='edit'){
   if(selected.value?.kind!=='password')throw new Error('请重新选择密码凭据')
   await api.update(selected.value.id,{expectedRevision:selected.value.revision??0,...identity,...(password.value?{password:password.value}:{})})
  }else if(mode.value==='generate')await api.generate(identity.name,passphrase.value,identity.username)
  else await api.save({...identity,kind:isPassword.value?'password':'key',...(isPassword.value?{password:password.value}:{...keyInput,passphrase:passphrase.value})})
  clearSecrets()
  if(disposed)return
  modal.value=false;await refresh();if(!disposed)emit('change')
 }catch(e){if(submittedKey){keyToken='';keyName.value=''}if(!disposed)notify(message(e),'error')}
 finally{if(!disposed)busy.value=false}
}
async function remove(item:Card){
 if(isReceived(item)){
  receivedKeys.value=receivedKeys.value.filter(key=>key.fingerprint!==item.fingerprint)
  if(chosen.value===item.id)chosen.value=''
  return
 }
 if(!api||busy.value)return
 if(!supported){notify(restartMessage,'info');return}
 busy.value=true
 try{
  if(isHardwareCard(item)){
   if(!await window.termdesk?.fido?.removeLocal(item.id))return
   if(receivedKeys.value.length)receivedKeys.value=receivedKeys.value.filter(key=>key.publicKey!==item.publicKey)
  }else await api.remove(item.id,item.revision??0)
  await refresh();if(!disposed)emit('change')}
 catch(e){if(!disposed)notify(message(e),'error')}
 finally{if(!disposed)busy.value=false}
}
async function copyPublicKey(item:Card){
 if(!canCopyPublicKey(item))return
 const revision=formRevision
 busy.value=true
 try{
  const publicKey=await getPublicKey(item)
  if(!publicKey||disposed||securityState.locked||revision!==formRevision)return
  try{await navigator.clipboard.writeText(publicKey)}catch{if(!disposed)notify('复制失败，请检查剪贴板权限','error');return}
  if(!disposed)notify('公钥已复制')
 }catch(error){if(!disposed)notify(message(error),'error')}
 finally{if(!disposed)busy.value=false}
}
watch(()=>props.revision,()=>{if(!securityState.locked)void refresh()})
watch(modal,value=>{if(!value){formRevision++;clearSecrets()}})
watch(()=>securityState.locked,locked=>{if(locked){detailId.value='';detailKey.value='';savedFido.value=[];fidoAction.value=undefined;formRevision++;refreshRevision++;modal.value=false;clearSecrets();menuId.value=''}else void refresh()})
watch(accountChanged,value=>{if(value&&modal.value)notify('更改账号后，下次连接需重新输入凭据。','info')})
watch(()=>filtered.value.map(item=>item.id),ids=>{if(linkedId.value&&!ids.includes(linkedId.value))linkedId.value='';if(menuTarget.value&&!ids.includes(menuTarget.value))void nextTick(()=>{if(document.activeElement===document.body)focusCard(menuTarget.value)})})
onDeactivated(()=>{linkedId.value='';detailId.value='';modal.value=false;exportItem.value=undefined;menuId.value='';formRevision++;clearSecrets()})
onBeforeUnmount(()=>{disposed=true;refreshRevision++;formRevision++;clearSecrets()})
onBeforeUnmount(()=>document.removeEventListener('keydown',shortcut))
onMounted(()=>{document.addEventListener('keydown',shortcut);void refresh()})
</script>
<template>
<section ref="pageElement" class="vault-page secondary-page keychain-page" aria-label="密钥管理" tabindex="-1">
 <header class="keychain-toolbar">
  <div class="keychain-create">
   <div v-for="group in createGroups" :key="group.label" class="keychain-action-group" role="group" :aria-label="group.label">
    <Button v-for="item in group.items" :key="item.id" class="keychain-direct-action" :variant="item.id==='generate'?'primary':'outline'" :disabled="group.disabled" @click="item.run()"><component :is="item.icon"/>{{ item.label }}</Button>
    <DropdownMenu :items="group.items" align="start" @select="id=>!group.disabled && group.items.find(item=>item.id===id)?.run()" @close-auto-focus="event=>{if(modal||fidoAction)event.preventDefault()}">
     <Button class="keychain-group-menu" :disabled="group.disabled">{{ group.label }}<ChevronDown/></Button>
    </DropdownMenu>
   </div>
  </div>
  <div class="keychain-tools">
   <span class="keychain-security" :class="{unavailable:!loading&&!available}" :title="storageStatus" :aria-label="storageStatus" role="status"><ShieldCheck aria-hidden="true"/></span>
   <div v-if="searchOpen" ref="searchBox" class="keychain-search"><Search aria-hidden="true"/><Input v-model="query" label="搜索凭据" placeholder="搜索名称、账号、算法或指纹…" @keydown.esc.prevent.stop="closeSearch"/><Button variant="ghost" size="icon-sm" :aria-label="query?'清空搜索':'收起搜索'" :title="query?'清空搜索':'收起搜索'" @click="query?clearSearch():closeSearch()"><X/></Button></div>
   <Button v-else class="keychain-search-toggle" variant="ghost" size="icon" aria-label="搜索凭据" :title="`搜索凭据 · ${shortcutLabel('F')}`" :aria-expanded="searchOpen" @click="focusSearch"><Search/></Button>
   <Button variant="ghost" size="icon" aria-label="刷新凭据" title="刷新凭据" :disabled="loading||busy||refreshing" @click="reload"><RotateCw :class="{spinning:refreshing}"/></Button>
   <div class="keychain-views" role="group" aria-label="凭据显示方式"><Button variant="ghost" size="icon" :class="{active:layout==='grid'}" :aria-pressed="layout==='grid'" aria-label="卡片视图" title="卡片视图" @click="layout='grid'"><LayoutGrid/></Button><Button variant="ghost" size="icon" :class="{active:layout==='list'}" :aria-pressed="layout==='list'" aria-label="列表视图" title="列表视图" @click="layout='list'"><List/></Button></div>
  </div>
 </header>
 <div class="keychain-content">
  <div class="keychain-heading"><h1>密钥管理<span aria-live="polite">{{hasFilters?filteredCount+' / '+totalCount:totalCount}} 项</span></h1><div class="keychain-filters"><Select :model-value="kind" :options="kindOptions" label="凭据类型" @update:model-value="setKind"/><Select v-model="sortOrder" :options="sortOptions" label="凭据排序"/></div></div>
  <div v-if="loading" class="empty-state" role="status"><p>正在读取凭据…</p></div>
  <div v-else-if="!filteredCount&&hasFilters" class="empty-state keychain-empty"><Search/><h2>未找到匹配的凭据</h2><Button @click="resetFilters">清除筛选</Button></div>
  <section v-for="section in loading?[]:sections" :key="section.kind" class="keychain-section" :aria-label="section.title">
   <h2 class="keychain-section-title">{{section.title}}<span>{{section.items.length}}</span>
   </h2>
   <div class="keychain-tiles" :class="{'keychain-list':layout==='list'}" role="list">
    <DropdownMenu v-for="item in section.items" :key="item.id" context appearance="hosts" :items="contextItems(item)" @select="menuAction(item.id,$event)" @open-change="openMenu(item.id,$event)" @interact-outside="interactOutside" @close-auto-focus="closeMenu(item.id,$event)">
    <article :ref="value=>registerCard(item.id,value)" class="keychain-tile" :class="{'device-credential':isHardwareCard(item),chosen:chosen===item.id,'menu-open':menuId===item.id,'hosts-open':linkedId===item.id}" role="listitem" tabindex="0" :aria-label="`${label(item)}，${item.username||'未设置账号'}，${typeLabel(item)}`" :aria-description="isPasswordCard(item)?'双击或按 Enter 编辑':'双击或按 Enter 查看详情'" aria-keyshortcuts="Enter Shift+F10" @click="chosen=item.id" @contextmenu="chosen=item.id" @dblclick="activate(item)" @keydown="cardKey($event,item)">
     <div class="keychain-icon"><Fingerprint v-if="section.kind==='fido2'"/><KeyRound v-else-if="!isPasswordCard(item)"/><LockKeyhole v-else/></div>
     <div class="keychain-identity"><h3 :title="label(item)">{{label(item)}}</h3><p>{{typeLabel(item)}}</p></div>
     <code v-if="(isReceived(item)||!isHardwareCard(item))&&item.fingerprint" class="keychain-fingerprint">{{item.fingerprint}}</code>
     <div class="keychain-card-actions">
      <PopoverRoot :open="linkedId===item.id" @update:open="toggleHosts(item.id,$event)">
       <PopoverTrigger as-child>
        <Button variant="ghost" size="icon-sm" class="keychain-host-button" :disabled="busy||!available" :aria-label="`查看 ${label(item)} 的关联主机`" @click.stop @dblclick.stop><Server/></Button>
       </PopoverTrigger>
       <PopoverPortal v-if="linkedId===item.id && !securityState.locked">
        <PopoverContent class="keychain-host-popover" side="bottom" :side-offset="5" :collision-padding="10" hide-when-detached>
         <div class="linked-heading">关联主机<PopoverClose as-child><Button variant="ghost" size="icon-sm" aria-label="关闭关联主机"><X/></Button></PopoverClose></div>
         <div class="linked-list">
          <div v-for="host in linkedHosts" :key="host.id" class="linked-row">
           <span>{{host.name}}</span><code>{{host.endpoint}}</code>
          </div>
          <div v-if="!linkedHosts.length" class="linked-row">未关联主机</div>
         </div>
         <PopoverArrow :width="14" :height="7" class="linked-arrow"/>
        </PopoverContent>
       </PopoverPortal>
      </PopoverRoot>
      <Button v-if="!isPasswordCard(item)" variant="ghost" size="icon-sm" :disabled="!canCopyPublicKey(item)" :aria-label="`复制 ${label(item)} 公钥`" :title="isHardwareCard(item)&&!item.publicKey?missingKey:'复制公钥'" @click.stop="copyPublicKey(item)" @dblclick.stop @keydown.stop><Copy/></Button>
      <Button v-if="isPasswordCard(item)" variant="ghost" size="icon-sm" :disabled="busy||!available||!supported" :aria-label="`编辑 ${label(item)}`" title="编辑" @click.stop="open('edit',item)" @dblclick.stop @keydown.stop><Pencil/></Button>
      <Button variant="ghost" size="icon-sm" :disabled="busy||!available||!supported" :aria-label="`删除 ${label(item)}`" :title="section.kind==='fido2'?'从 TermDesk 移除':'删除'" @click.stop="remove(item)" @dblclick.stop @keydown.stop><Trash2/></Button>
     </div>
    </article>
    </DropdownMenu>
   </div>
  </section>
 </div>
 <Dialog :open="Boolean(detail)" title="密钥详情" :appearance="remoteDetail?'remote-key':undefined" :busy="busy" @update:open="!$event && (detailId='')" @close-auto-focus="restoreEditorFocus">
  <div v-if="detail" :class="{'key-detail-grid':!remoteDetail}">
   <dl class="key-details" :class="{'remote-fields':remoteDetail}">
    <dt>名称</dt><dd>{{detail.name||'未设置'}}</dd>
    <dt>用户名</dt><dd>{{detail.username||'未设置'}}</dd>
    <dt>类型</dt><dd>{{sectionKind(detail)==='fido2'?'FIDO2':typeLabel(detail)}}</dd>
   </dl>
   <div v-if="remoteDetail" class="remote-fields remote-method">
    <span>登录方式</span>
    <div class="remote-choices" role="group" aria-label="登录方式">
     <Button v-for="(text,route) in remoteLoginLabels" :key="route" :aria-pressed="loginRoute===route" :disabled="busy" @click="loginRoute=route">
      <MonitorCheck v-if="route==='mac'" aria-hidden="true"/><CreditCard v-else aria-hidden="true"/>{{text}}
     </Button>
    </div>
   </div>
   <dl class="key-details" :class="{'remote-fields remote-info':remoteDetail}">
    <template v-if="isHardwareCard(detail)"><dt>RP ID</dt><dd>{{detail.application}}</dd></template>
    <template v-if="isHardwareCard(detail)&&(!isReceived(detail)||detail.credentialIdHash)"><dt>凭据 ID 摘要</dt><dd>{{detail.credentialIdHash||detail.id}}</dd></template>
    <template v-else-if="detail.fingerprint"><dt>指纹</dt><dd>{{detail.fingerprint}}</dd></template>
    <dt>{{detailKey.startsWith('-----BEGIN')?'公钥（PEM）':'公钥'}}</dt>
    <dd><code v-if="detailKey">{{detailKey}}</code><span v-else>{{detailKeyError||'正在读取…'}}</span></dd>
   </dl>
   <p v-if="isReceived(detail)" class="login-hint">未读取到有效用户名或凭据摘要，仅可查看和复制公钥。请检查钥匙上的账号并重新读取。</p>
  </div>
  <template v-if="detail && isHardwareCard(detail)" #footer>
   <Button :disabled="!canCopyPublicKey(detail)" @click="copyPublicKey(detail)"><Copy/>复制公钥</Button>
   <Button v-if="remoteDetail" class="remote-finish" variant="primary" :disabled="busy" @click="finishDetail">{{routeChanged?'保存修改':'完成'}}</Button>
  </template>
 </Dialog>
 <CredentialExportDialog v-if="exportItem" :key="exportItem.id" :item="exportItem" @close="exportItem=undefined" @close-auto-focus="restoreEditorFocus"/>
 <Dialog v-model:open="modal" :title="titles[mode]" :busy="busy" @close-auto-focus="restoreEditorFocus">
  <form id="vault-form" class="host-form" @submit.prevent="save">
   <label>名称（可选）<Input v-model="name" label="凭据名称" placeholder="未填写时显示账号" maxlength="120" :disabled="busy"/></label>
   <label>账号<Input v-model="username" label="凭据账号" autocomplete="username" required maxlength="256" :disabled="busy"/></label>
   <label v-if="isPassword">密码<Input v-model="password" label="保存的密码" type="password" autocomplete="new-password" :required="mode!=='edit'" :placeholder="mode==='edit'?'留空保留原密码':'请输入密码'" maxlength="8192" :disabled="busy"/></label>
   <div v-if="isImport" class="key-import-field">
    <div class="key-import-source" role="group" aria-label="私钥导入方式"><Button :disabled="busy" :aria-pressed="keySource==='file'" @click="setKeySource('file')">选择文件</Button><Button :disabled="busy" :aria-pressed="keySource==='content'" @click="setKeySource('content')">填写内容</Button></div>
    <label v-if="keySource==='file'">私钥文件<Button class="key-file-button" :disabled="busy" @click="choose"><Upload/><span>{{keyName||'选择私钥文件'}}</span></Button></label>
    <label v-else>私钥内容<Textarea v-model="privateKey" class="key-content-editor" label="私钥内容" rows="7" maxlength="1048576" autocomplete="off" autocapitalize="off" autocorrect="off" :spellcheck="false" required placeholder="粘贴完整私钥内容" :disabled="busy"/></label>
   </div>
   <label v-if="!isPassword">私钥口令<Input v-model="passphrase" label="保存的私钥口令" type="password" autocomplete="new-password" placeholder="可留空，与私钥一起加密保存" maxlength="8192" :disabled="busy"/></label>
  </form>
  <template #footer><Button :disabled="busy" @click="modal=false">取消</Button><Button variant="primary" form="vault-form" type="submit" :disabled="busy||(mode==='import'&&!hasImportKey)">{{busy?'处理中…':'保存'}}</Button></template>
 </Dialog>
</section>
</template>
<style scoped>
:global(.keychain-host-popover){
 z-index:110;width:min(296px,calc(100vw - 20px));padding:0 14px 5px;
 border:1px solid var(--popover-border,var(--border));border-radius:13px;
 background:var(--popover,var(--card));color:var(--popover-foreground,var(--foreground));
 box-shadow:var(--popover-shadow,0 9px 26px rgb(0 0 0 / 18%));font-size:13px;line-height:19px;
}
.linked-arrow{fill:var(--popover,var(--card))}
.linked-heading,.linked-row{display:flex;align-items:center;justify-content:space-between}
.linked-heading{min-height:42px;font-weight:600;margin-right:-6px}
.linked-heading .button{color:var(--muted-foreground)}
.linked-list{max-height:min(360px,calc(var(--reka-popover-content-available-height) - 50px));overflow:auto;overscroll-behavior:contain}
.linked-row{min-height:39px;border-top:1px solid var(--border);padding:8px 0;flex-wrap:wrap;gap:3px 12px;overflow-wrap:anywhere;user-select:text}
.linked-row code{font:12px/18px 'Source Code Pro',monospace;color:var(--muted-foreground)}
.key-details{display:grid;grid-template-columns:auto minmax(0,1fr);gap:12px 16px;margin:0;font-size:13px;line-height:1.5}.key-details dt{color:var(--muted-foreground)}.key-details dd{margin:0;overflow-wrap:anywhere;user-select:text}.key-details code{white-space:pre-wrap}
.key-detail-grid{display:grid;grid-template-columns:auto minmax(0,1fr);gap:12px 16px;font-size:13px;line-height:1.5}
.key-detail-grid>.key-details{display:contents}
.key-detail-grid>.login-hint{grid-column:1/-1}
.remote-fields{display:grid;grid-template-columns:76px minmax(0,1fr);gap:12px 14px;font-size:13px;line-height:1.55}
.remote-method{align-items:center;margin:17px 0 19px;row-gap:7px}
.remote-method>span,.remote-fields dt{color:light-dark(#627982,#a2a8bd)}
.remote-choices{display:grid;grid-template-columns:1fr 1fr;gap:7px}
.remote-choices>.button{--control-background:light-dark(#f4f6f8,#282b3d);height:37px;min-height:37px;padding:0;gap:7px;font-size:13px;border:1px solid var(--border);border-radius:8px;background:var(--control-background);font-weight:400}
.remote-choices>.button[aria-pressed=true]{--control-background:light-dark(#e5f2ff,#1d3857);--control-hover:var(--control-background);background:var(--control-background);color:light-dark(#086fce,#58afff);border-color:var(--primary);font-weight:600}
.remote-choices>.button[aria-pressed=false]:hover{border-color:var(--muted-foreground)}
.remote-choices>.button>svg{width:16px;height:16px}
.remote-info{border-top:1px solid var(--border);padding-top:18px}
.remote-info dd,.remote-info code{font:12px/19px ui-monospace,"SF Mono",Consolas,monospace;word-break:break-all}
.remote-finish.button{min-width:88px}
@media(max-width:452px){
 .remote-fields{grid-template-columns:71px minmax(0,1fr);column-gap:9px}
 .remote-choices{grid-column:1/-1}
 .remote-choices>.button{font-size:12px;gap:5px}
 .remote-info dd,.remote-info code{font-size:11px;line-height:17px}
}
@media(pointer:coarse){.remote-choices>.button{min-height:44px}}
.keychain-page.secondary-page{display:flex;flex-direction:column;min-height:0;min-width:0;padding:0;overflow:hidden}
.keychain-page{container:keychain / inline-size}
.keychain-group-menu.button{display:none}
.keychain-toolbar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;padding:14px 22px;border-bottom:1px solid var(--border);background:var(--surface);flex-shrink:0}
.keychain-create,.keychain-tools{display:flex;align-items:center;gap:8px;min-width:0}.keychain-create{flex-wrap:wrap;column-gap:20px}.keychain-action-group{display:flex;align-items:center;gap:8px;flex-wrap:wrap}.keychain-tools{margin-left:auto}
.keychain-action-group>.button{height:34px;min-height:34px;padding:0 12px;font-size:12px;white-space:nowrap}.keychain-action-group>.button>svg{width:16px;height:16px}
.keychain-tools>.button,.keychain-views>.button{height:32px;width:32px;min-height:32px;padding:0}.keychain-tools svg{width:16px;height:16px}
.keychain-security{display:flex;align-items:center;justify-content:center;width:28px;height:32px;color:var(--success)}.keychain-security>svg{width:16px;height:16px}.keychain-security.unavailable{color:var(--destructive)}
.keychain-views{display:flex;gap:2px;padding:2px;border-radius:8px;background:var(--muted)}.keychain-views>.button{color:var(--muted-foreground);border-radius:6px}.keychain-views>.button.active{background:var(--card);color:var(--foreground)}
.keychain-search{position:relative;display:flex;align-items:center;min-width:0;width:260px}.keychain-search>svg{position:absolute;left:10px;color:var(--muted-foreground);pointer-events:none}.keychain-search :deep(input){height:34px;padding-left:34px;padding-right:34px;font-size:12px}.keychain-search>.button{position:absolute;right:3px;width:28px;height:28px;min-height:28px;padding:0}
.keychain-content{flex:1;min-height:0;min-width:0;overflow:auto;padding:20px 22px 28px}
.keychain-heading{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:12px;margin-bottom:22px}.keychain-heading h1{display:flex;align-items:center;gap:10px;margin:0;font-size:16px;line-height:24px;font-weight:500}.keychain-heading h1>span{font-size:12px;font-weight:400;color:var(--muted-foreground)}
.keychain-filters{display:flex;gap:8px;min-width:0}.keychain-filters :deep(.input){width:116px;height:32px;font-size:12px}
.keychain-section+.keychain-section{margin-top:26px}.keychain-section-title{display:flex;align-items:center;gap:8px;margin:0 0 12px;font-size:13px;line-height:20px;font-weight:500}.keychain-section-title>span{font-size:12px;font-weight:400;color:var(--muted-foreground)}
.keychain-tiles{display:grid;grid-template-columns:repeat(auto-fill,minmax(min(250px,100%),1fr));gap:13px 10px}
.keychain-tile{display:flex;align-items:center;gap:10px;height:60px;min-width:0;padding:10px 12px;border:0;border-radius:14px;background:var(--card);color:var(--foreground);outline:none;box-shadow:inset 0 0 0 1px transparent;cursor:pointer;transition:background-color 150ms,box-shadow 150ms}
.keychain-tile:hover{background:var(--host-card-hover,var(--muted))}.keychain-tile.chosen,.keychain-tile.menu-open,.keychain-tile:focus-visible{box-shadow:inset 0 0 0 1px var(--selection,var(--primary))}
.keychain-icon{display:grid;place-items:center;flex-shrink:0;width:40px;height:40px;border-radius:12px;background:var(--primary-soft);color:var(--primary)}.keychain-icon>svg{width:20px;height:20px}
.keychain-identity{flex:1;min-width:0}.keychain-identity h3{margin:0;font-size:13px;font-weight:500;line-height:19px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.keychain-identity p{margin:0;font-size:11px;line-height:15px;color:var(--muted-foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.keychain-card-actions{display:flex;gap:2px;flex-shrink:0;opacity:0;pointer-events:none;transition:opacity 150ms}.keychain-card-actions>.button{height:28px;width:28px;min-height:28px;padding:0;color:var(--muted-foreground)}.keychain-card-actions svg{width:15px;height:15px}.keychain-card-actions>.button:hover{color:var(--foreground)}
.keychain-card-actions>.keychain-host-button[aria-expanded=true]{color:var(--primary);background:var(--primary-soft)}
.keychain-tile.menu-open>.keychain-card-actions,.keychain-tile.hosts-open>.keychain-card-actions,.keychain-tile:hover>.keychain-card-actions,.keychain-tile:focus-within>.keychain-card-actions{opacity:1;pointer-events:auto}
.keychain-fingerprint{display:none;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--muted-foreground)}
.keychain-list{grid-template-columns:minmax(0,1fr);gap:6px}.keychain-list .keychain-tile{height:54px;border-radius:8px;padding-block:7px}.keychain-list .keychain-icon{width:32px;height:32px;border-radius:8px}.keychain-list .keychain-identity{flex:1}.keychain-list .keychain-fingerprint{display:block;flex:0 1 260px;max-width:35%}
.keychain-empty{padding-block:48px}
.login-hint{margin:0;color:var(--muted-foreground);font-size:12px;line-height:18px;min-height:36px}
.host-form>.form-hint{margin-top:-8px;line-height:1.5}
.key-import-field{display:grid;gap:16px;min-width:0}.key-import-field>label{display:grid;gap:7px;min-width:0}
.key-import-source{display:flex;gap:8px}.key-import-source>.button{flex:1;min-width:0}.key-import-source>.button[aria-pressed=true]{background:var(--primary-soft);border-color:var(--primary);color:var(--primary)}
.key-file-button{min-width:0;max-width:100%}.key-file-button>span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.key-content-editor{min-height:160px;max-height:320px;resize:vertical;font:12px/1.5 'Source Code Pro',ui-monospace,monospace}
@container keychain (max-width:760px){
 .keychain-create{column-gap:8px}
 .keychain-create .keychain-direct-action{display:none}
 .keychain-create .keychain-group-menu{display:inline-flex}
}
@container keychain (max-width:990px){
 .keychain-toolbar:has(.keychain-search) .keychain-direct-action{display:none}
 .keychain-toolbar:has(.keychain-search) .keychain-group-menu{display:inline-flex}
}
@media(max-width:540px){.key-content-editor{font-size:16px}.key-import-source>.button,.key-file-button{min-height:44px}}
@media(max-width:900px){.keychain-toolbar{gap:10px}.keychain-tools:has(.keychain-search){flex:1;flex-wrap:wrap}.keychain-search{flex:1;min-width:160px}}
@media(max-width:540px){.keychain-toolbar{padding:12px 16px}.keychain-content{padding:18px 16px 24px}.keychain-create{gap:6px}.keychain-action-group>.button{padding:0 8px;font-size:11px}.keychain-heading{margin-bottom:18px}.keychain-list .keychain-fingerprint{display:none}.keychain-search{width:100%;flex-basis:100%;order:1}.keychain-tools:has(.keychain-search){justify-content:flex-end}.keychain-tile{padding-inline:10px;gap:8px}.keychain-card-actions{gap:0}}
@media(hover:none),(pointer:coarse){.keychain-card-actions{opacity:1;pointer-events:auto}}
@media(pointer:coarse){.keychain-card-actions>.button,.keychain-tools>.button,.keychain-views>.button{width:44px;height:44px;min-height:44px}.keychain-tile{min-height:60px;padding-block:8px}.keychain-action-group>.button{min-height:44px;height:auto}.keychain-search :deep(input),.keychain-filters :deep(.input){height:44px;font-size:16px}}
@media(prefers-reduced-motion:reduce){.keychain-tile,.keychain-card-actions{transition:none}.spinning{animation:none!important}}
</style>
