import { ref } from 'vue'
import { notify } from './tips'
import { MAX_SNIPPETS, normalizeSnippetInput, parseSnippets, snippetId, type Snippet, type SnippetApi, type SnippetInput } from '../../shared/snippets'

const previewKey='termdesk-preview-snippets-v1',revisionKey='termdesk-snippets-revision-v1'
export const snippets=ref<Snippet[]>([]),snippetsLoading=ref(false),snippetsError=ref('')
export const snippetsSupported=!window.termdesk||Boolean(window.termdesk.snippets)
export const snippetsUnavailableReason='请重启 TermDesk 调试模式以启用命令片段'
let readRevision=0,loaded=false
const sorted=(entries:Snippet[])=>[...entries].sort((a,b)=>b.updatedAt-a.updatedAt||a.id.localeCompare(b.id))
function previewRead(){return parseSnippets(JSON.parse(localStorage.getItem(previewKey)||'[]'))}
const previewApi:SnippetApi={
 async list(){return previewRead()},
 async save(value){
  const input=normalizeSnippetInput(value),entries=previewRead(),index=input.id?entries.findIndex(item=>item.id===input.id):-1
  if(input.id&&index<0)throw new Error('命令片段已不存在，请刷新后重试')
  if(input.expectedUpdatedAt!==undefined&&input.expectedUpdatedAt!==entries[index]?.updatedAt)throw new Error('命令片段已更改，请重新打开后编辑')
  const duplicate=entries.find(item=>item.command===input.command&&item.id!==input.id)
  if(duplicate){if(input.id)throw new Error('相同命令的片段已存在');return duplicate}
  if(index<0&&entries.length>=MAX_SNIPPETS)throw new Error('最多保存 1000 个命令片段')
  const previous=entries[index],now=Math.max(Date.now(),(previous?.updatedAt??0)+1)
  const entry:Snippet={id:input.id||crypto.randomUUID(),name:input.name,command:input.command,createdAt:previous?.createdAt??now,updatedAt:now}
  if(index<0)entries.push(entry);else entries[index]=entry
  localStorage.setItem(previewKey,JSON.stringify(parseSnippets(entries)))
  return entry
 },
 async remove(value,expectedUpdatedAt){const id=snippetId(value),entries=previewRead();if(!entries.some(item=>item.id===id))throw new Error('命令片段已不存在，请刷新后重试');if(expectedUpdatedAt!==undefined&&expectedUpdatedAt!==entries.find(e=>e.id===id)?.updatedAt)throw new Error('命令片段已更改，请重新确认删除');localStorage.setItem(previewKey,JSON.stringify(entries.filter(item=>item.id!==id)))},
}
function api(){
 if(!window.termdesk)return previewApi
 if(!window.termdesk.snippets)throw new Error(snippetsUnavailableReason)
 return window.termdesk.snippets
}
export function snippetError(error:unknown){
 const message=error instanceof Error?error.message:'命令片段操作失败，请重试'
 return /No handler registered.*snippets:/.test(message)?snippetsUnavailableReason:message.replace(/^Error invoking remote method '[^']+': Error: /,'')
}
export async function refreshSnippets(){
 const revision=++readRevision;snippetsLoading.value=true
 try{const entries=parseSnippets(await api().list());if(revision===readRevision){snippets.value=sorted(entries);snippetsError.value='';loaded=true}}
 catch(error){if(revision===readRevision){snippetsError.value=snippetError(error);notify(snippetsError.value,'error')}}
 finally{if(revision===readRevision)snippetsLoading.value=false}
}
function notifyChange(){try{localStorage.setItem(revisionKey,Date.now()+':'+crypto.randomUUID())}catch{/* The local change is already persisted by the main process. */}}
export async function saveSnippet(input:SnippetInput){
 try{
  const entry=await api().save(normalizeSnippetInput(input));readRevision++
  snippets.value=sorted([entry,...snippets.value.filter(item=>item.id!==entry.id)]);snippetsError.value='';notifyChange()
  await refreshSnippets();return entry
 }catch(error){const message=snippetError(error);snippetsError.value=message;throw new Error(message)}
}
export async function removeSnippet(id:string,expectedUpdatedAt?:number){
 try{await api().remove(snippetId(id),expectedUpdatedAt);readRevision++;snippets.value=snippets.value.filter(item=>item.id!==id);snippetsError.value='';notifyChange();await refreshSnippets()}
 catch(error){const message=snippetError(error);snippetsError.value=message;throw new Error(message)}
}
function storageChanged(event:StorageEvent){if(loaded&&(event.key===revisionKey||!window.termdesk&&event.key===previewKey))void refreshSnippets()}
function focused(){if(loaded)void refreshSnippets()}
window.addEventListener('storage',storageChanged);window.addEventListener('focus',focused)
if(import.meta.hot)import.meta.hot.dispose(()=>{window.removeEventListener('storage',storageChanged);window.removeEventListener('focus',focused)})
