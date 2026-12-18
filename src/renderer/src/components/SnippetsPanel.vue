<script setup lang="ts">
import { computed, nextTick, onMounted, ref, useId, watch } from 'vue'
import { Ellipsis, Pencil, Plus, RotateCw, Search, Trash2 } from '@lucide/vue'
import type { Snippet } from '../../../shared/snippets'
import { snippets, snippetsLoading, snippetsSupported, refreshSnippets, saveSnippet, removeSnippet, snippetError } from '../snippets'
import { notify } from '../tips'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import DropdownMenu from './ui/DropdownMenu.vue'
import Input from './ui/Input.vue'

const props=defineProps<{connected:boolean;selectedId?:string}>()
const emit=defineEmits<{paste:[command:string]}>()
const query=ref(''),activeId=ref(props.selectedId||''),expandedId=ref(''),list=ref<HTMLElement>()
const filtered=computed(()=>snippets.value.filter(item=>(item.name+'\n'+item.command).toLowerCase().includes(query.value.toLowerCase())))
const editorOpen=ref(false),editingId=ref(''),name=ref(''),command=ref(''),busy=ref(false)
const deleting=ref(false),deleteTarget=ref<Snippet|null>(null)
const formId='snippet-form-'+useId()
const menuItems=computed(()=>[
 {id:'edit',label:'编辑片段',icon:Pencil,disabled:busy.value},
 {id:'remove',label:'删除片段',icon:Trash2,danger:true,disabled:busy.value},
])
function reveal(id:string){activeId.value=id;void nextTick(()=>list.value?.querySelector<HTMLElement>(`[data-snippet-id="${id}"]`)?.scrollIntoView({block:'nearest'}))}
watch(()=>props.selectedId,id=>{if(id)reveal(id)})
onMounted(()=>{void refreshSnippets();if(props.selectedId)reveal(props.selectedId)})
function paste(item:Snippet){if(props.connected)emit('paste',item.command)}
let editedAt:number|undefined
function edit(item?:Snippet){editedAt=item?.updatedAt;editingId.value=item?.id||'';name.value=item?.name||'';command.value=item?.command||'';editorOpen.value=true}
function action(item:Snippet,id:string){if(busy.value)return;if(id==='edit')edit(item);else if(id==='remove'){deleteTarget.value=item;deleting.value=true}}
async function save(){
 if(busy.value)return;busy.value=true
 try{const item=await saveSnippet({...(editingId.value?{id:editingId.value,expectedUpdatedAt:editedAt}:{}),name:name.value,command:command.value});query.value='';editorOpen.value=false;reveal(item.id)}
 catch(error){notify(snippetError(error),'error')}finally{busy.value=false}
}
async function remove(){
 if(busy.value||!deleteTarget.value)return;busy.value=true
 try{const id=deleteTarget.value.id;await removeSnippet(id,deleteTarget.value.updatedAt);if(activeId.value===id)activeId.value='';if(expandedId.value===id)expandedId.value='';deleting.value=false;deleteTarget.value=null}
 catch(error){notify(snippetError(error),'error')}finally{busy.value=false}
}
</script>

<template>
 <section class="terminal-tool-panel snippet-panel" aria-label="命令片段">
  <header class="snippet-heading"><h2>Snippets</h2><Button variant="ghost" size="sm" :disabled="!snippetsSupported||busy" @click="edit()"><Plus/>新建</Button></header>
  <div class="terminal-search"><Search/><input v-model="query" aria-label="搜索命令片段" placeholder="搜索命令片段…" maxlength="256" autocorrect="off" autocapitalize="off" spellcheck="false"/><Button variant="ghost" size="icon-sm" aria-label="刷新命令片段" :disabled="snippetsLoading" @click="refreshSnippets"><RotateCw :class="{spinning:snippetsLoading}"/></Button></div>
  <div ref="list" class="terminal-history-list snippet-list">
   <div v-for="item in filtered" :key="item.id" :data-snippet-id="item.id" class="command-row snippet-row" :class="{selected:activeId===item.id,expanded:expandedId===item.id}">
    <button class="command-row-main snippet-command" :title="item.command" aria-description="单击展开完整命令，双击填入终端，不执行" :aria-expanded="expandedId===item.id" @click="activeId=item.id;expandedId=expandedId===item.id?'':item.id" @dblclick="paste(item)"><strong>{{item.name}}</strong><span v-if="item.command!==item.name">{{item.command}}</span></button>
    <div class="command-row-actions">
     <DropdownMenu :items="menuItems" @select="action(item,$event)"><Button variant="ghost" size="icon-sm" :aria-label="`更多片段操作 ${item.name}`" title="编辑或删除片段" :disabled="busy" @click.stop @dblclick.stop><Ellipsis/></Button></DropdownMenu>
     <Button variant="ghost" size="sm" :aria-label="`填入命令片段 ${item.name}，不执行`" title="填入终端，不执行" :disabled="!connected" @click.stop="$event.detail<2&&paste(item)" @dblclick.stop>Paste</Button>
    </div>
   </div>
   <p v-if="!filtered.length&&(snippetsLoading||query)" class="terminal-tool-hint">{{snippetsLoading?'正在读取…':'没有匹配的命令片段'}}</p>
  </div>
 <Dialog v-model:open="editorOpen" :title="editingId?'编辑命令片段':'新建命令片段'" :busy="busy">
  <form :id="formId" class="host-form" @submit.prevent="save"><label>名称<Input v-model="name" label="片段名称" maxlength="128" required placeholder="例如：检查磁盘空间"/></label><label>命令<textarea v-model="command" class="input snippet-editor" aria-label="片段命令" rows="6" maxlength="8192" required spellcheck="false" placeholder="输入命令或脚本…" autocorrect="off" autocapitalize="off"/></label></form>
  <template #footer><Button :disabled="busy" @click="editorOpen=false">取消</Button><Button variant="primary" type="submit" :form="formId" :disabled="busy||!snippetsSupported">{{busy?'保存中…':'保存'}}</Button></template>
 </Dialog>
 <Dialog v-model:open="deleting" title="删除命令片段" description="删除后无法恢复。" :busy="busy"><p class="snippet-delete-name">{{deleteTarget?.name}}</p><template #footer><Button :disabled="busy" @click="deleting=false">取消</Button><Button variant="destructive" :disabled="busy" @click="remove">删除</Button></template></Dialog>
 </section>
</template>

<style scoped>
.snippet-panel{display:flex;flex-direction:column;overflow:hidden}
.snippet-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px}
.snippet-heading h2{margin:0;font-size:13px;line-height:20px;font-weight:500}
.snippet-heading .button{height:30px;min-height:30px;padding:0 8px;font-size:12px}
.snippet-heading svg{width:15px;height:15px}
.snippet-list{min-height:60px}
.snippet-command strong,.snippet-command span{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.snippet-command strong{font-size:13px;font-weight:500;line-height:20px}
.snippet-command span{font-size:11px;line-height:18px;opacity:.8;margin-top:2px}
.snippet-editor{height:auto;min-height:132px;font-family:"Source Code Pro",monospace;line-height:1.6}
.snippet-row.expanded .snippet-command strong,.snippet-row.expanded .snippet-command span{white-space:pre-wrap;overflow-wrap:anywhere;overflow:visible;text-overflow:clip}
.snippet-delete-name{overflow-wrap:anywhere}
</style>
