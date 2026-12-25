<script setup lang="ts">
import {computed,ref,watch} from 'vue'
import {ArrowUp,File,Folder,FolderOpen,PlugZap,X} from '@lucide/vue'
import {teamActions,type TeamEntry,type TeamFileAction} from '../../../shared/team'
import {pageItems,teamBytes,reportTeamError} from '../teamView'
import {teamConnection} from '../teamConnection'
import {notify} from '../tips'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'

import type {TakeLocalInput} from '../../../shared/team'
const props=defineProps<{takeLocal?:TakeLocalInput;action:TeamFileAction;grantId:string}>()
const emit=defineEmits<{renew:[]}>()
const api=window.termdesk!.team!
const listing=props.action==='sftp.list',rename=props.action==='sftp.rename'
const actionName=teamActions[props.action]
const busy=ref(false),path=ref(listing?'/':''),destination=ref(''),folder=ref(''),search=ref('')
const progress=ref<{bytes:number;total:number}>(),entries=ref<TeamEntry[]>([])
const filtered=computed(()=>{
  const q=search.value.trim().toLowerCase()
  return entries.value.filter(entry=>entry.name.toLowerCase().includes(q))
})
const {items,page,pages}=pageItems(filtered,50)
watch(search,()=>{page.value=1})
const {id,state,connect,close,reason}=teamConnection(props,{
  interrupted:()=>busy.value&&!listing,
  reset(){
    folder.value=search.value=''
    entries.value=[]
    busy.value=false
    progress.value=undefined
  },
  ready(){if(listing)void run('/')},
  receive(event){if(event.type==='progress'&&busy.value)progress.value={bytes:event.bytes,total:event.total}}
})
function child(name:string){return folder.value==='/'?'/'+name:folder.value+'/'+name}
function up(){return folder.value.slice(0,folder.value.lastIndexOf('/'))||'/'}
async function run(remote=path.value){
  if(state.value!=='connected'||!id.value||busy.value)return
  busy.value=true
  progress.value=undefined
  const attempt=id.value
  try{
    const res=await api.file(attempt,{action:props.action,path:remote,...(rename?{destination:destination.value}:{})})
    if(attempt!==id.value||res.cancelled)return
    if(listing){
      path.value=folder.value=remote
      entries.value=(res.items||[]).sort((a,b)=>Number(b.type==='directory')-Number(a.type==='directory')||a.name.localeCompare(b.name))
      search.value=''
      page.value=1
    }else{
      notify(actionName+'已完成'+(res.bytes===undefined?'':' · '+teamBytes(res.bytes)))
      path.value=destination.value=''
    }
  }catch(error){
    if(attempt===id.value){
      if(listing)path.value=folder.value||'/'
      reportTeamError(error)
    }
  }finally{
    if(attempt===id.value){busy.value=false;progress.value=undefined}
  }
}
async function copy(name:string){
  try{await navigator.clipboard.writeText(child(name));notify('已复制远端路径')}
  catch{notify('无法复制远端路径','error')}
}
</script>
<template>
  <section class="team-files">
    <div class="row">
      <h1>{{actionName}}</h1>
      <Button v-if="state!=='closed'" size="sm" @click="close()"><X/>{{busy?'中断并断开':'断开连接'}}</Button>
    </div>
    <p v-if="state==='connecting'">正在连接…</p>
    <div v-else-if="state==='closed'" class="row">
      <p>{{reason}}</p>
      <Button v-if="takeLocal" size="sm" @click="emit('renew')"><PlugZap/>重新选择凭据</Button>
      <Button v-else size="sm" @click="connect"><PlugZap/>重新连接</Button>
    </div>
    <template v-else>
      <p>路径从授权根目录 / 开始。此会话仅允许{{actionName.slice(5)}}，其他操作须另行授权。{{action==='sftp.upload'||action==='sftp.download'?'仅新建文件，不覆盖同名文件。':''}}</p>
      <form @submit.prevent="run()">
        <label>{{listing?'目录路径':'远端文件路径'}}<Input v-model="path" label="远端路径" :placeholder="listing?'/':'/目录/文件名'" :disabled="busy" required maxlength="4096"/></label>
        <label v-if="rename">改为<Input v-model="destination" label="新的远端路径" placeholder="/目录/新文件名" :disabled="busy" required maxlength="4096"/></label>
        <Button type="submit" :variant="action==='sftp.delete'?'destructive':'primary'" :disabled="busy||!path||(rename&&!destination)">
          {{busy?'操作中…':listing?'浏览目录':action==='sftp.upload'?'选择文件并上传':actionName.slice(5)}}
        </Button>
      </form>
      <div class="row" v-if="progress">
        <progress :value="progress.bytes" :max="progress.total||1" aria-label="文件传输进度"/>
        <span>{{teamBytes(progress.bytes)}} / {{teamBytes(progress.total)}}</span>
      </div>
      <template v-if="listing&&folder">
        <div class="row">
          <Button size="sm" :disabled="busy||folder==='/'" @click="run(up())"><ArrowUp/>上一级</Button>
          <p class="path">{{folder}}</p>
          <Input v-model="search" label="筛选文件" type="search" placeholder="筛选文件"/>
        </div>
        <p v-if="!filtered.length">{{entries.length?'没有匹配的项目。':'当前目录为空。'}}</p>
        <div v-else class="entries">
          <div v-for="entry in items" :key="entry.name" class="entry">
            <Folder v-if="entry.type==='directory'"/><File v-else/>
            <span>{{entry.name}}</span><small>{{entry.type==='directory'?'目录':entry.type==='file'?teamBytes(entry.size):'其他'}}</small>
            <time>{{new Date(entry.mtime*1000).toLocaleString()}}</time>
            <Button v-if="entry.type==='directory'" size="sm" :disabled="busy" @click="run(child(entry.name))"><FolderOpen/>打开</Button>
            <Button v-else size="sm" :disabled="busy" @click="copy(entry.name)">复制路径</Button>
          </div>
        </div>
        <div class="row" v-if="pages>1">
          <Button size="sm" :disabled="page<=1" @click="page--">上一页</Button>
          <span>{{page}} / {{pages}} · {{filtered.length}} 项</span>
          <Button size="sm" :disabled="page>=pages" @click="page++">下一页</Button>
        </div>
      </template>
    </template>
  </section>
</template>
<style scoped>
.team-files{flex:1;overflow:auto;padding:24px;display:flex;flex-direction:column;gap:16px;container-type:inline-size}
.team-files>*{flex-shrink:0}
h1,p{margin:0}h1{font-size:18px}
p,time,small{color:var(--muted-foreground);line-height:1.65;font-size:13px;overflow-wrap:anywhere}
.row,form{display:flex;align-items:center;gap:10px;justify-content:space-between;flex-wrap:wrap}
form{align-items:flex-end}
label{display:grid;gap:8px;flex:1;min-width:185px}
.row :deep(input){width:min(200px,100%)}
.entries{border:1px solid var(--border);border-radius:10px;background:var(--card);padding:0 15px}
.entry{display:grid;gap:10px;grid-template-columns:16px minmax(40px,1fr) auto auto 96px;align-items:center;padding:10px 0}
.entry+.entry{border-top:1px solid var(--border)}
.entry>svg{height:16px;width:16px;color:var(--primary)}
.entry span,.path{overflow-wrap:anywhere;user-select:text;white-space:pre-wrap}
.path,progress{flex:1}
@container (max-width:580px){.entry{grid-template-columns:16px minmax(40px,1fr) auto 96px}.entry time{display:none}}
</style>
