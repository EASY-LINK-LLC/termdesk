<script setup lang="ts">
import type { GroupRow } from '../../../shared/hostGroups'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { ArrowLeft, ArrowUp, ArrowDown, Search, X, ChevronDown, Tag, HardDrive } from '@lucide/vue'
import type { Host } from '../../../shared/model'
import HostSystemIcon from './HostSystemIcon.vue'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import DropdownMenu from './ui/DropdownMenu.vue'

const props=withDefaults(defineProps<{hosts:Host[];groups?:GroupRow[]}>(),{groups:()=>[]})
const emit=defineEmits<{cancel:[];connect:[hostId:string];local:[]}>()
const query=ref(''),scope=ref(''),tag=ref(''),descending=ref(false),searchBox=ref<HTMLElement>()
const selectedRow=ref('')
const scopeItems=computed(()=>[
 {id:'',label:'未分组',checked:scope.value===''},
 ...props.groups.map(row=>({id:row.id,label:row.path,checked:scope.value===row.id})),
])
const scopeLabel=computed(()=>scopeItems.value.find(item=>item.id===scope.value)?.label||'未分组')
const tags=computed(()=>[...new Set(props.hosts.flatMap(host=>host.tags))].sort((a,b)=>a.localeCompare(b)))
const tagItems=computed(()=>[{id:'',label:'全部标签',checked:!tag.value},...tags.value.map(value=>({id:value,label:value,checked:tag.value===value}))])
const scopedGroups = computed(() => {
  const id = scope.value
  if (!id) return new Set([''])
  return new Set(props.groups.filter(row => row.lineage.includes(id)).map(row => row.id))
})
watch(scopeItems, items => { if (!items.some(item => item.id === scope.value)) scope.value = '' })
function inScope(host:Host){return scopedGroups.value.has(host.group)}
function matches(name:string,address:string,username:string,tags:string[]){const value=query.value.trim().toLocaleLowerCase();return(!tag.value||tags.includes(tag.value))&&(!value||[name,address,username,...tags].join(' ').toLocaleLowerCase().includes(value))}
function compare(a:{name:string;address:string},b:{name:string;address:string}){return(descending.value?-1:1)*(a.name.localeCompare(b.name,undefined,{numeric:true,sensitivity:'base'})||a.address.localeCompare(b.address,undefined,{numeric:true}))}
const hosts=computed(()=>props.hosts.filter(host=>inScope(host)&&matches(host.name,host.address,host.username,host.tags)).sort(compare))
watch(hosts,()=>{if(!hosts.value.some(value=>value.id===selectedRow.value))selectedRow.value=''})
function chooseRow(id:string){selectedRow.value=id}
function activateRow(id:string,event?:KeyboardEvent){if(event?.repeat)return;chooseRow(id);emit('connect',id)}
function detail(value:Host){const rdp=value.protocol==='rdp';return[rdp?'RDP':'ssh',value.username||'',value.name.includes(value.address)?'':value.address+(value.port&&value.port!==(rdp?3389:22)?':'+value.port:'')].filter(Boolean).join(' · ')}
function reset(){query.value='';scope.value='';tag.value='';void nextTick(()=>searchBox.value?.querySelector('input')?.focus())}
onMounted(()=>{void nextTick(()=>searchBox.value?.querySelector('input')?.focus())})
</script>

<template>
<section class="sftp-host-picker file-pane" aria-label="选择 SFTP 主机" @keydown.esc.stop.prevent="emit('cancel')">
 <header class="picker-header">
  <Button variant="ghost" size="icon" aria-label="返回文件列表" title="返回文件列表" @click="emit('cancel')"><ArrowLeft/></Button>
  <div class="picker-heading">
   <h2>选择主机</h2>
   <DropdownMenu :items="scopeItems" align="start" @select="scope=$event">
    <Button variant="ghost" class="picker-scope" :aria-label="'筛选主机分组：'+scopeLabel" :title="scopeLabel">
     <span>{{scopeLabel}}</span><ChevronDown/>
    </Button>
   </DropdownMenu>
  </div>
  <Button variant="primary" class="picker-local" aria-label="选择本机文件" @click="emit('local')"><HardDrive/><span>Local</span></Button>
 </header>
 <div class="picker-tools">
  <div ref="searchBox" class="picker-search"><Search/><Input v-model="query" label="搜索 SFTP 主机" placeholder="搜索名称、IP 或用户名" maxlength="256"/><Button v-if="query" variant="ghost" size="icon-sm" aria-label="清空主机搜索" @click="query='' "><X/></Button></div>
  <DropdownMenu :items="tagItems" @select="tag=$event"><Button variant="ghost" size="icon" :class="{active:Boolean(tag)}" :aria-label="tag?'按标签筛选：'+tag:'按标签筛选主机'" :title="tag||'按标签筛选'"><Tag/></Button></DropdownMenu>
  <Button variant="ghost" size="icon" :aria-label="descending?'改为按名称升序':'改为按名称降序'" :title="descending?'名称降序':'名称升序'" @click="descending=!descending"><ArrowDown v-if="descending"/><ArrowUp v-else/></Button>
 </div>
 <div class="picker-results">
  <section v-if="hosts.length" aria-label="已保存主机"><h3>主机库</h3><ul><li v-for="host in hosts" :key="host.id"><button type="button" class="picker-row" :class="{selected:selectedRow===host.id}" :aria-pressed="selectedRow===host.id" aria-description="单击选中，双击或按 Enter 连接" :title="host.name+' · '+host.username+'@'+host.address+':'+host.port" @click="chooseRow(host.id)" @dblclick="activateRow(host.id)" @keydown.enter.prevent="activateRow(host.id,$event)"><HostSystemIcon :host="host" :tags="host.tags"/><span class="picker-identity"><strong>{{host.name}}</strong><small>{{detail(host)}}</small></span></button></li></ul></section>
  <div v-if="!hosts.length&&(query||scope!=='all'||tag)" class="picker-empty"><Search/><p>没有匹配的主机</p><Button variant="ghost" @click="reset">清除筛选</Button></div>
 </div>
</section>
</template>

<style scoped>
.sftp-host-picker{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;overflow:hidden;background:var(--sftp-background,var(--background));color:var(--sftp-foreground,var(--foreground));font-family:var(--sftp-font-family,inherit)}
.picker-header{display:flex;align-items:center;gap:10px;min-height:54px;padding:10px 16px;background:var(--sftp-surface,var(--surface));flex-shrink:0}
.picker-header>.button{width:32px;height:32px;min-height:32px;padding:0;flex-shrink:0}
.picker-heading{display:flex;align-items:center;gap:8px;min-width:0;flex:1}
.picker-heading h2{flex:none;font-size:14px;line-height:20px;font-weight:600;margin:0}
.picker-heading .button.picker-scope{min-width:0;height:28px;min-height:28px;padding:0 8px;gap:4px;border:1px solid var(--sftp-border,var(--border));border-radius:6px;font-size:12px;font-weight:400}
.picker-scope span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.picker-scope svg{width:14px;height:14px;flex-shrink:0}
.picker-header>.button.picker-local{display:inline-flex;align-items:center;gap:7px;flex-shrink:0;width:auto;height:34px;min-height:34px;padding:0 12px;border-radius:8px;background:var(--sftp-selection,var(--primary));color:var(--sftp-selection-foreground,var(--primary-foreground));font-size:13px}.picker-header .picker-local svg{width:18px;height:18px;flex-shrink:0}.picker-header>.button.picker-local:hover:not(:disabled){background:color-mix(in srgb,var(--sftp-selection,var(--primary)) 86%,var(--sftp-foreground,var(--foreground)))}
.picker-tools{display:flex;align-items:center;gap:6px;padding:6px 16px 12px;background:var(--sftp-surface,var(--surface));flex-shrink:0}.picker-tools>.button{width:32px;height:32px;min-height:32px;padding:0;flex-shrink:0}
.picker-header .button,.picker-tools .button{border:0;background:transparent;color:var(--sftp-foreground,var(--foreground))}.picker-header .button:hover:not(:disabled),.picker-tools .button:hover:not(:disabled),.picker-tools .button.active{background:var(--sftp-hover,var(--muted))}.picker-header>.button svg,.picker-tools>.button svg{width:18px;height:18px}
.picker-search{position:relative;display:flex;align-items:center;flex:1;min-width:0}.picker-search>svg{position:absolute;left:8px;width:16px;height:16px;pointer-events:none;color:var(--sftp-muted-foreground,var(--muted-foreground))}.picker-search :deep(.input){width:100%;height:34px;min-width:0;border-color:transparent;background:transparent;padding-left:32px;padding-right:30px;font-size:12px;color:var(--sftp-foreground,var(--foreground))}.picker-search :deep(.input:focus){border-color:var(--ring)}.picker-search>.button{position:absolute;right:3px;width:25px;height:25px;min-height:25px;padding:0}.picker-search>.button svg{width:14px;height:14px}
.picker-results{flex:1;min-height:0;overflow:auto;overscroll-behavior:contain;padding:8px 16px 18px}.picker-results h3{font-size:13px;line-height:20px;font-weight:600;margin:12px 12px 10px}.picker-results section+section{margin-top:18px}.picker-results ul{list-style:none;padding:0;margin:0}
.picker-row{display:flex;align-items:center;gap:13px;width:100%;min-height:62px;padding:10px 12px;text-align:left;border-radius:8px;color:var(--sftp-foreground,var(--foreground));cursor:pointer;transition:background-color 150ms,box-shadow 150ms}.picker-row:hover{background:var(--sftp-hover,var(--muted))}.picker-row.selected{background:color-mix(in srgb,var(--sftp-selection,var(--primary)) 18%,var(--sftp-background,var(--background)));box-shadow:inset 0 0 0 1px var(--sftp-selection,var(--primary))}.picker-row.selected:hover{background:color-mix(in srgb,var(--sftp-selection,var(--primary)) 24%,var(--sftp-background,var(--background)))}.picker-row:focus-visible{outline:1px solid var(--ring);outline-offset:-2px}.picker-row :deep(.system-icon){width:40px;height:40px;border-radius:11px;flex-shrink:0}.picker-row :deep(.system-icon img){width:26px;height:26px}.picker-row :deep(.system-icon>svg){width:24px;height:24px}
.picker-identity{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1}.picker-identity strong{font-size:13px;line-height:18px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.picker-identity small{font-size:11px;line-height:16px;color:var(--sftp-muted-foreground,var(--muted-foreground));overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.picker-empty{display:flex;flex-direction:column;align-items:center;gap:12px;padding:44px 20px;color:var(--sftp-muted-foreground,var(--muted-foreground));font-size:12px;text-align:center}.picker-empty>svg{width:24px;height:24px}.picker-empty p{margin:0}.picker-empty .button{font-size:12px}
@media(max-width:540px){.picker-header,.picker-tools{padding-inline:10px}.picker-header>.button,.picker-tools>.button{width:44px;height:44px;min-height:44px}.picker-header>.button.picker-local{width:auto;height:44px;min-height:44px}.picker-search :deep(.input){height:44px;font-size:16px}.picker-results{padding-inline:8px}.picker-row{min-height:64px}}
@media(prefers-reduced-motion:reduce){.picker-row{transition:none}}
</style>
