<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { Search, ChevronDown, ChevronLeft, ChevronRight, Folder, File, Link, X, ArrowUp, ArrowDown, HardDrive } from '@lucide/vue'
import { filePaneDisplayPath, type FilePaneId } from '../../../shared/sftpWorkspace'
import type { FileItem, Listing } from '../../../shared/files'
import HostSystemIcon from './HostSystemIcon.vue'
import { isMac } from '../platform'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import DropdownMenu from './ui/DropdownMenu.vue'
interface Session { id:string; name:string; address:string; port?:number; tags?:string[] }
const props=withDefaults(defineProps<{sessions:Session[];session:string;listing:Listing;busy:boolean;canBack:boolean;canForward:boolean;canDownload:boolean;rdp?:boolean;rdpRoot?:string;copying?:boolean;readStatus?:string;readError?:string;local?:boolean;localRoot?:string;errorOpen?:boolean;side:FilePaneId;transferDestination:string;transferReason?:string;dropActive?:boolean;dropDirectory?:string|null;canDrag?:boolean;nativeDrag?:boolean}>(),{local:false,localRoot:'',errorOpen:false,transferReason:'',dropActive:false,dropDirectory:null,canDrag:false,nativeDrag:false})
const emit=defineEmits<{
 'update:session':[id:string];navigate:[path:string];navigateAncestor:[levels:number];back:[];forward:[];refresh:[];mkdir:[];rename:[item:FileItem];remove:[items:FileItem[]];download:[items:FileItem[]];upload:[items:FileItem[]];choose:[];selectHost:[];openFile:[item:FileItem,chooseApp:boolean];permissions:[items:FileItem[]];close:[];error:[message:string];dragStart:[event:DragEvent,items:FileItem[]];nativeDragStart:[event:PointerEvent,items:FileItem[]];dragEnd:[];dragOver:[event:DragEvent,directory:string|null];dragLeave:[event:DragEvent];drop:[event:DragEvent,directory:string|null]
}>()
const filterOpen=ref(false),query=ref(''),showHidden=ref(false),selected=ref<string[]>([]),anchor=ref(''),parentSelected=ref(false)
const editingPath=ref(false),pathDraft=ref(''),pathBox=ref<HTMLElement>(),pathTrail=ref<HTMLElement>(),filterBox=ref<HTMLElement>(),grid=ref<HTMLElement>()
const sortKey=ref<'name'|'modified'|'size'|'kind'>('name'),sortDescending=ref(false)
let nativePointer:{id:number;x:number;y:number;item:FileItem;element:HTMLElement;captured:boolean}|undefined,suppressNativeClick=false
const currentSession=computed(()=>props.sessions.find(s=>s.id===props.session))
const locationName=computed(()=>props.local?'本地':'远程')
const pathError=ref('')
const localWindows=computed(()=>/^[a-z]:[\\/]|^\\\\/i.test(props.localRoot))
const localBase=computed(()=>(localWindows.value?props.localRoot.replace(/\\/g,'/'):props.localRoot).replace(/\/+$/,'')||'/')
function absoluteDriveRoot(path:string){return/^[a-z]:$/i.test(path)?path+'/':path}
function unavailableAncestor(index:number){return props.local&&localWindows.value&&localBase.value.startsWith('//')&&index===0}
const rdpBase=computed(()=>(props.rdpRoot||'').replace(/\\/g,'/').replace(/\/+$/,''))
const displayedPath=computed(()=>props.local || props.rdp ? filePaneDisplayPath(props.local ? props.localRoot : props.rdpRoot || '', props.listing.path) : props.listing.path)
const kindName=(item:FileItem)=>item.kind==='directory'?'folder':item.kind==='symlink'?'link':item.kind==='other'?'other':extension(item.name)||'file'
function extension(name:string){const index=name.lastIndexOf('.');return index>0?name.slice(index+1).toLowerCase():''}
const rows=computed(()=>props.listing.items.filter(item=>(showHidden.value||!item.name.startsWith('.'))&&item.name.toLocaleLowerCase().includes(query.value.toLocaleLowerCase())).sort((a,b)=>{
 const folders=Number(b.kind==='directory')-Number(a.kind==='directory');if(folders)return folders
 const aValue=sortKey.value==='kind'?kindName(a):a[sortKey.value],bValue=sortKey.value==='kind'?kindName(b):b[sortKey.value]
 const difference=typeof aValue==='number'&&typeof bValue==='number'?aValue-bValue:String(aValue).localeCompare(String(bValue),undefined,{numeric:true,sensitivity:'base'})
 return (sortDescending.value?-1:1)*(difference||a.name.localeCompare(b.name,undefined,{numeric:true}))
}))
const selection=computed(()=>rows.value.filter(item=>selected.value.includes(item.name)))
const one=computed(()=>selection.value.length===1?selection.value[0]:undefined)
const regularSelection=computed(()=>selection.value.length>0&&selection.value.every(item=>item.kind==='file'||item.kind==='directory'))
const editablePermissions=computed(()=>selection.value.length>0&&selection.value.every(item=>item.kind==='file'||item.kind==='directory'))
const pathParts=computed(()=>{
 const parts=props.listing.path.split('/').filter(Boolean)
 if(props.rdp)return [{name:props.rdpRoot||'共享目录',path:'/',fullPath:rdpBase.value+'/'},...parts.map((name,index)=>{const path='/'+parts.slice(0,index+1).join('/');return {name,path,fullPath:rdpBase.value+path}})]
 if(!props.local)return parts.length?parts.map((name,index)=>{const path='/'+parts.slice(0,index+1).join('/');return{name,path:path as string|null,fullPath:path}}):[{name:'/',path:'/' as string|null,fullPath:'/'}]
 const baseParts=localBase.value.split('/').filter(Boolean),prefix=localWindows.value?(localBase.value.startsWith('//')?'//':''):'/'
 const ancestors=baseParts.length?baseParts.map((name,index)=>({name,path:index===baseParts.length-1?'':null,fullPath:absoluteDriveRoot(prefix+baseParts.slice(0,index+1).join('/'))})):[{name:'/',path:'',fullPath:'/'}]
 return[...ancestors,...parts.map((name,index)=>{const path=parts.slice(0,index+1).join('/');return{name,path,fullPath:(localBase.value==='/'?'':localBase.value)+'/'+path}})]
})
const parentPath=computed(()=>props.local?(props.listing.path?props.listing.path.split('/').slice(0,-1).join('/'):null):(props.listing.path==='/'?null:props.listing.path.split('/').slice(0,-1).join('/')||'/'))
const dateFormatter=new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'})
function modified(value:number){return value?dateFormatter.format(value):'—'}
function size(value:number){if(value<1000)return value+' B';if(value<1000000)return(value/1000).toFixed(2)+' kB';if(value<1000000000)return(value/1000000).toFixed(2)+' MB';return(value/1000000000).toFixed(2)+' GB'}
function joined(name:string){return props.local?(props.listing.path?props.listing.path+'/':'')+name:(props.listing.path==='/'?'':props.listing.path)+'/'+name}
function clearSelection(){selected.value=[];anchor.value='';parentSelected.value=false}
function selectParent(){if(props.busy||parentPath.value===null)return;clearSelection();parentSelected.value=true;grid.value?.focus({preventScroll:true})}
function openParent(){if(!props.busy&&parentPath.value!==null)emit('navigate',parentPath.value)}
watch([()=>props.session,()=>props.listing.path,()=>props.localRoot],()=>{clearSelection();cancelPath();clearNativePointer()})
watch(()=>props.listing.items,()=>{const names=new Set(props.listing.items.map(item=>item.name));selected.value=selected.value.filter(name=>names.has(name))})
watch([query,showHidden],clearSelection)
async function revealFile(name:string){
 if(name.startsWith('.'))showHidden.value=true
 if(!name.toLocaleLowerCase().includes(query.value.toLocaleLowerCase()))query.value=''
 await nextTick()
 if(!props.listing.items.some(item=>item.name===name))return
 parentSelected.value=false;selected.value=[name];anchor.value=name
 await nextTick()
 grid.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:'nearest'})
}
defineExpose({revealFile})
function toggleFilter(){filterOpen.value=!filterOpen.value;if(!filterOpen.value)query.value='';else void nextTick(()=>filterBox.value?.querySelector('input')?.focus())}
function editPath(){if(props.busy)return;pathDraft.value=displayedPath.value;pathError.value='';editingPath.value=true;void nextTick(()=>{const field=pathBox.value?.querySelector('input');field?.focus();field?.select()})}
function cancelPath(){editingPath.value=false;pathDraft.value=displayedPath.value;pathError.value=''}
function blurPath(){if(!props.errorOpen)cancelPath()}
function reportPathError(message:string){pathError.value=message;emit('error',message)}
function cancelPathAndFocus(){cancelPath();void nextTick(()=>pathTrail.value?.querySelector<HTMLButtonElement>('.breadcrumb-edit')?.focus())}
function navigatePart(path:string|null,index:number){
 if(props.busy||unavailableAncestor(index))return
 if(props.local&&path===null){emit('navigateAncestor',localBase.value.split('/').filter(Boolean).length-1-index);return}
 if(path!==null&&path!==props.listing.path)emit('navigate',path)
}
function revealCurrentPath(){if(pathTrail.value)pathTrail.value.scrollLeft=pathTrail.value.scrollWidth}
watch([pathParts,editingPath],()=>{if(!editingPath.value)void nextTick(revealCurrentPath)})
function outsidePath(event:PointerEvent){if(!props.errorOpen&&editingPath.value&&event.target instanceof Node&&!pathBox.value?.contains(event.target))cancelPath()}
onMounted(()=>{document.addEventListener('pointerdown',outsidePath,true);revealCurrentPath()})
onBeforeUnmount(()=>{document.removeEventListener('pointerdown',outsidePath,true);clearNativePointer()})
function submitPath(){
 let value=pathDraft.value.trim();if(props.busy)return;if(!value){cancelPath();return}
 if(props.rdp){
  value=value.replace(/\\/g,'/')
  if(/^[a-z]:/i.test(value)){
   const base=rdpBase.value.toLowerCase(),path=value.toLowerCase()
   if(!base||path!==base&&!path.startsWith(base+'/')){reportPathError('请输入共享目录内的路径');return}
   value=value.slice(base.length)||'/'
  }
  if(!value.startsWith('/'))value=joined(value)
  value=value.replace(/\/+$/,'')||'/'
 }
 if(props.local){
  const windows=localWindows.value;if(windows)value=value.replace(/\\/g,'/')
  if(value.startsWith('/')||/^[a-z]:/i.test(value)){
   const base=localBase.value,compare=(path:string)=>windows?path.toLowerCase():path
   if(compare(value)===compare(base))value=''
   else if(base==='/'&&value.startsWith('/'))value=value.slice(1)
   else if(compare(value).startsWith(compare(base+'/')))value=value.slice(base.length+1)
   else{reportPathError('请在当前本机目录内导航；其他位置请使用“选择目录”');return}
  }
  if(value.includes('\0')||value.split(/[\\/]/).includes('..')){reportPathError('路径不能超出当前本机目录');return}
  value=value.split('/').filter(part=>part&&part!=='.').join('/')
 }
 cancelPath();emit('navigate',value)
}
function sort(key:typeof sortKey.value){if(sortKey.value===key)sortDescending.value=!sortDescending.value;else{sortKey.value=key;sortDescending.value=false}}
function select(item:FileItem,event:MouseEvent){
 if(props.busy)return
 parentSelected.value=false
 const modifier=event.metaKey||event.ctrlKey
 if(event.shiftKey&&anchor.value){const b=rows.value.findIndex(row=>row.name===item.name),found=rows.value.findIndex(row=>row.name===anchor.value),a=found<0?b:found;const range=rows.value.slice(Math.min(a,b),Math.max(a,b)+1).map(row=>row.name);selected.value=modifier?[...new Set([...selected.value,...range])]:range}
 else if(modifier){selected.value=selected.value.includes(item.name)?selected.value.filter(name=>name!==item.name):[...selected.value,item.name];anchor.value=item.name}
 else{selected.value=[item.name];anchor.value=item.name}
 grid.value?.focus({preventScroll:true})
}
function contextSelect(item:FileItem){if(props.busy)return;parentSelected.value=false;if(!selected.value.includes(item.name)){selected.value=[item.name];anchor.value=item.name}}
function startDrag(item:FileItem,event:DragEvent){
 if(props.nativeDrag||props.busy||props.errorOpen||!props.canDrag||!['file','directory'].includes(item.kind)){event.preventDefault();return}
 contextSelect(item)
 if(!regularSelection.value){event.preventDefault();return}
 emit('dragStart',event,selection.value)
}
function clearNativePointer(){
 const pending=nativePointer;nativePointer=undefined
 if(pending?.captured)try{pending.element.releasePointerCapture?.(pending.id)}catch{/* Capture can already be released by the native drag. */}
}
function beginNativePointer(item:FileItem,event:PointerEvent){
 suppressNativeClick=false;clearNativePointer()
 if(!props.nativeDrag||!props.canDrag||props.busy||props.errorOpen||event.button!==0||event.isPrimary===false||!['file','directory'].includes(item.kind))return
 const element=event.currentTarget as HTMLElement
 nativePointer={id:event.pointerId,x:event.clientX,y:event.clientY,item,element,captured:false}
 try{if(element.setPointerCapture){element.setPointerCapture(event.pointerId);nativePointer.captured=true}}catch{/* The pointer can end before capture is granted. */}
}
function moveNativePointer(event:PointerEvent){
 const pending=nativePointer;if(!pending||event.pointerId!==pending.id)return
 if(!(event.buttons&1)||!props.nativeDrag||!props.canDrag||props.busy||props.errorOpen||!rows.value.some(item=>item.name===pending.item.name&&item.kind===pending.item.kind)){clearNativePointer();return}
 if(Math.hypot(event.clientX-pending.x,event.clientY-pending.y)<=5)return
 contextSelect(pending.item)
 if(!regularSelection.value){clearNativePointer();return}
 const items=selection.value
 suppressNativeClick=true;event.preventDefault();clearNativePointer();emit('nativeDragStart',event,items)
}
function endNativePointer(event:PointerEvent){if(nativePointer?.id===event.pointerId)clearNativePointer()}
function clickRow(item:FileItem,event:MouseEvent){if(suppressNativeClick){suppressNativeClick=false;return}select(item,event)}
watch([()=>props.nativeDrag,()=>props.canDrag,()=>props.busy,()=>props.errorOpen],()=>{if(!props.nativeDrag||!props.canDrag||props.busy||props.errorOpen)clearNativePointer()})
function directoryAt(event:DragEvent){const row=event.target instanceof Element?event.target.closest<HTMLElement>('[data-drop-directory]'):null;return row&&grid.value?.contains(row)?row.dataset.dropDirectory??null:null}
function open(item:FileItem,chooseApp=false){if(props.busy)return;if(item.kind==='directory')emit('navigate',joined(item.name));else if(!props.local&&!props.rdp&&item.kind==='file')emit('openFile',item,chooseApp)}
function selectAll(){if(!props.busy){parentSelected.value=false;selected.value=rows.value.map(item=>item.name);anchor.value=rows.value[0]?.name||''}}
function unavailable(reason:string){return props.busy?'正在处理，请稍候':reason}
const editsBlocked=computed(()=>props.busy||Boolean(props.rdp&&(props.readStatus||props.readError)))
const canRemove=computed(()=>!editsBlocked.value&&selection.value.length>0&&(!props.rdp||regularSelection.value))
const editActions=computed(()=>[
 {id:'rename',label:'重命名',disabled:editsBlocked.value||!one.value||props.rdp&&!regularSelection.value,reason:unavailable('选择一个项目')},
 {id:'delete',label:'删除',danger:true,disabled:!canRemove.value,reason:unavailable('请先选择项目')},
])
const newFolder=computed(()=>({id:'mkdir',label:'新建文件夹',disabled:editsBlocked.value,reason:'请等待读取目录完成'}))
const closeFileConnection={id:'close',label:'关闭文件连接',disabled:false,danger:true,separatorBefore:true}
const copyAction = computed(() => {
 const count = selection.value.length
 const direction = props.side === 'left' ? '右栏 →' : '左栏 ←'
 return {
  id: props.local || props.rdp ? 'upload' : 'download',
  label: count ? `复制 ${count} 项到${direction}` : `复制到${direction}`,
  description: props.transferDestination,
  disabled: props.busy || !regularSelection.value || !props.canDownload,
  reason: unavailable(props.canDownload ? '请选择普通文件或目录' : props.transferReason || '请先打开目标目录'),
 }
})
const actions=computed(()=>props.local||props.rdp?[
 {id:'open',label:'打开',disabled:props.busy||!parentSelected.value&&one.value?.kind!=='directory',reason:unavailable('选择一个文件夹')},
 copyAction.value,
 ...(props.rdp?editActions.value:[]),
 {id:'refresh',label:'刷新',disabled:props.busy,reason:'正在处理，请稍候',separatorBefore:true},
 ...(props.rdp?[newFolder.value]:[{id:'choose',label:'选择目录…'}]),
 {id:'hidden',label:'显示隐藏文件',checked:showHidden.value},
 {id:'select-all',label:'全选',disabled:props.busy||!rows.value.length,reason:unavailable('没有可选择的项目')},
 ...(props.rdp?[closeFileConnection]:[]),
]:[
 {id:'open',label:'打开',disabled:props.busy||!parentSelected.value&&(!one.value||!['file','directory'].includes(one.value.kind)),reason:unavailable('选择一个普通文件或目录')},
 ...(isMac?[{id:'open-with',label:'打开方式…',disabled:props.busy||one.value?.kind!=='file',reason:unavailable('选择一个普通文件')}]:[]),
 copyAction.value,
 ...editActions.value,
 {id:'refresh',label:'刷新',disabled:props.busy,reason:'正在处理，请稍候',separatorBefore:true},
 newFolder.value,
 {id:'hidden',label:'显示隐藏文件',checked:showHidden.value},
 {id:'permissions',label:'编辑权限…',disabled:props.busy||!editablePermissions.value,reason:unavailable('选择普通文件或目录')},
 {id:'select-all',label:'全选',disabled:props.busy||!rows.value.length,reason:unavailable('没有可选择的项目')},
 closeFileConnection,
])
function action(id:string){const item=actions.value.find(value=>value.id===id);if(!item||item.disabled)return
 switch(id){case'open':if(parentSelected.value)openParent();else if(one.value)open(one.value);break;case'open-with':if(one.value)open(one.value,true);break;case'download':emit('download',selection.value);break;case'upload':emit('upload',selection.value);break;case'choose':emit('choose');break;case'rename':if(one.value)emit('rename',one.value);break;case'delete':emit('remove',selection.value);break;case'refresh':emit('refresh');break;case'mkdir':emit('mkdir');break;case'hidden':showHidden.value=!showHidden.value;break;case'permissions':emit('permissions',selection.value);break;case'select-all':selectAll();break;case'close':emit('close');break}
}
function onKey(event:KeyboardEvent){if((event.target as HTMLElement).closest('input,textarea,select,button'))return
 if((event.metaKey||event.ctrlKey)&&event.key.toLowerCase()==='a'){event.preventDefault();selectAll();return}
 if(event.key==='Escape'){event.preventDefault();clearSelection();return}
 if(event.key==='Enter'&&parentSelected.value){event.preventDefault();openParent();return}
 if(event.key==='Enter'&&one.value){event.preventDefault();open(one.value);return}
 if((event.key==='Backspace'||event.altKey&&event.key==='ArrowUp')&&parentPath.value!==null&&!props.busy){event.preventDefault();emit('navigate',parentPath.value);return}
 if(event.key==='Delete'&&!props.local&&canRemove.value){event.preventDefault();emit('remove',selection.value);return}
 if(event.key==='ArrowDown'||event.key==='ArrowUp'){event.preventDefault();if(props.busy)return;const current=rows.value.findIndex(item=>item.name===selected.value.at(-1));if(event.key==='ArrowUp'&&parentPath.value!==null&&(parentSelected.value||current===0)){selectParent();return}if(!rows.value.length)return;parentSelected.value=false;const index=Math.max(0,Math.min(rows.value.length-1,current+(event.key==='ArrowDown'?1:-1)));const next=rows.value[index];selected.value=[next.name];anchor.value=next.name;void nextTick(()=>grid.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:'nearest'}))}
}
</script>
<template>
<section class="file-pane remote-directory" :aria-label="locationName+'文件浏览器'">
 <header class="remote-header">
  <Button variant="ghost" class="remote-location" :aria-label="local?'选择文件位置':'选择 SFTP 主机'" :title="local?localRoot:currentSession?.address" @click="emit('selectHost')"><HardDrive v-if="local"/><HostSystemIcon v-else :host="currentSession?{address:currentSession.address,port:currentSession.port??22}:undefined" :tags="currentSession?.tags||[]"/><span>{{local?'Local':currentSession?.name||'选择主机'}}</span><ChevronDown class="location-chevron"/></Button>
  <span class="remote-header-space"/>
  <Button variant="ghost" class="remote-filter-toggle" :aria-expanded="filterOpen" :aria-label="'筛选'+locationName+'文件开关'" @click="toggleFilter"><Search/><span>Filter</span></Button>
  <DropdownMenu :items="actions" appearance="files" @select="action"><Button variant="ghost" class="remote-actions" :aria-label="locationName+'文件操作'" title="Actions"><span>Actions</span><ChevronDown/></Button></DropdownMenu>
 </header>
 <div class="remote-navigation">
  <Button variant="ghost" size="icon" :aria-label="locationName+'后退'" :title="busy?'正在处理，请稍候':canBack?'后退':'没有可后退的目录'" :disabled="!canBack||busy" @click="emit('back')"><ChevronLeft/></Button>
  <Button variant="ghost" size="icon" :aria-label="locationName+'前进'" :title="busy?'正在处理，请稍候':canForward?'前进':'没有可前进的目录'" :disabled="!canForward||busy" @click="emit('forward')"><ChevronRight/></Button>
  <form v-if="editingPath" ref="pathBox" class="remote-path-editor" @submit.prevent="submitPath"><Input v-model="pathDraft" :label="locationName+'目录路径'" maxlength="4096" :disabled="busy" :aria-invalid="Boolean(pathError)" @keydown.escape.prevent.stop="cancelPathAndFocus" @blur="blurPath"/></form>
  <nav v-else ref="pathTrail" class="remote-breadcrumb" :aria-label="locationName+'目录路径'" @click.self="editPath">
   <template v-for="(part,i) in pathParts" :key="part.fullPath"><ChevronRight v-if="i" aria-hidden="true"/><button type="button" class="breadcrumb-segment" :disabled="busy||unavailableAncestor(i)" :aria-current="part.path!==null&&part.path===listing.path?'location':undefined" :title="part.fullPath" @click="navigatePart(part.path,i)"><Folder aria-hidden="true"/><span>{{part.name}}</span></button></template>
   <button type="button" class="breadcrumb-edit" :aria-label="'编辑'+locationName+'路径'" :title="'编辑'+locationName+'路径'" :disabled="busy" @click="editPath"/>
  </nav>
 </div>
 <div v-if="filterOpen" ref="filterBox" class="remote-filter"><Search/><Input v-model="query" :label="'筛选'+locationName+'文件'" placeholder="Filter" maxlength="256" @keydown.escape="query='';filterOpen=false"/><Button v-if="query" variant="ghost" size="icon-sm" :aria-label="'清空'+locationName+'文件筛选'" @click="query=''"><X/></Button></div>
 <DropdownMenu :items="actions" appearance="files" context @select="action"><div ref="grid" class="remote-grid" :class="{'drop-active':dropActive&&dropDirectory===null}" role="grid" :aria-label="locationName+'文件列表'" aria-multiselectable="true" :aria-busy="busy||!!readStatus" tabindex="0" @keydown="onKey" @dragenter="emit('dragOver',$event,directoryAt($event))" @dragover="emit('dragOver',$event,directoryAt($event))" @dragleave="emit('dragLeave',$event)" @drop="emit('drop',$event,directoryAt($event))">
  <div class="remote-columns" role="row"><div v-for="column in [{key:'name',title:'名称'},{key:'modified',title:'修改时间'},{key:'size',title:'大小'},{key:'kind',title:'类型'}] as const" :key="column.key" role="columnheader" :aria-sort="sortKey===column.key?(sortDescending?'descending':'ascending'):'none'"><button type="button" :title="column.title+'：'+(sortKey===column.key&&!sortDescending?'降序排列':'升序排列')" :disabled="busy" @click="sort(column.key)"><span>{{column.title}}</span><span class="sort-indicator" aria-hidden="true"><ArrowDown v-if="sortKey===column.key&&sortDescending"/><ArrowUp v-else-if="sortKey===column.key"/></span></button></div></div>
  <div v-if="parentPath!==null" class="remote-row remote-parent" data-drop-directory=".." :class="{selected:parentSelected}" role="row" :aria-label="locationName+'上级目录'" :aria-selected="parentSelected" @contextmenu="selectParent"><button type="button" :aria-label="locationName+'上级目录'" :disabled="busy" @click="selectParent" @dblclick="openParent" @keydown.enter.prevent="openParent"><Folder/><span>..</span></button></div>
  <p v-if="busy&&!listing.items.length" class="remote-empty" role="status">正在读取…</p>
  <template v-if="!busy||listing.items.length"><div v-for="item in rows" :key="item.name" class="remote-row" :class="{selected:selected.includes(item.name),'drop-target':dropActive&&dropDirectory===item.name&&item.kind==='directory'}" :data-drop-directory="item.kind==='directory'?item.name:undefined" role="row" :aria-label="`${locationName} ${item.name}`" :aria-selected="selected.includes(item.name)" :draggable="!nativeDrag&&canDrag&&!busy&&!errorOpen&&(item.kind==='file'||item.kind==='directory')" @pointerdown="beginNativePointer(item,$event)" @pointermove="moveNativePointer" @pointerup="endNativePointer" @pointercancel="endNativePointer" @lostpointercapture="endNativePointer" @dragstart="startDrag(item,$event)" @dragend="emit('dragEnd')" @click="clickRow(item,$event)" @dblclick="open(item)" @contextmenu="contextSelect(item)">
   <div class="remote-name" role="gridcell" :title="item.name"><Folder v-if="item.kind==='directory'" class="remote-folder-icon"/><Link v-else-if="item.kind==='symlink'"/><span v-else class="remote-file-icon"><File/><small v-if="extension(item.name)">{{extension(item.name).slice(0,5)}}</small></span><span class="remote-name-text"><strong>{{item.name}}</strong><small>{{item.permissions||'—'}}</small></span></div>
   <div role="gridcell" class="remote-date">{{modified(item.modified)}}</div><div role="gridcell">{{item.kind==='file'?size(item.size):'—'}}</div><div role="gridcell" class="remote-kind">{{kindName(item)}}</div>
  </div><div v-if="!rows.length&&readError" class="remote-empty"><p>{{readError}}</p><Button variant="ghost" @click="emit('refresh')">重试</Button></div><div v-else-if="!rows.length&&!readStatus" class="remote-empty"><p>{{query?'没有匹配的文件':'没有显示的文件'}}</p><Button v-if="!showHidden&&listing.items.some(item=>item.name.startsWith('.'))" variant="ghost" @click="showHidden=true">显示隐藏文件</Button></div></template>
 </div></DropdownMenu>
 <footer class="remote-footer"><span v-if="dropActive" role="status" class="remote-drop-hint" :title="dropDirectory===null?displayedPath:joined(dropDirectory)">{{dropDirectory===null?'松开以复制到此目录':'松开以复制到文件夹“'+dropDirectory+'”'}}</span><span v-else-if="busy" role="status">{{copying?'正在复制…':listing.items.length?'正在刷新…':'正在读取…'}}</span><span v-else-if="readStatus" role="status">{{readStatus}}</span><span v-else>{{rows.length}} 项</span><span v-if="selection.length">已选 {{selection.length}} 项</span></footer>
</section>
</template>
<style scoped>
.remote-directory{display:flex;flex-direction:column;flex:1;min-height:0;min-width:0;max-width:100%;overflow:hidden;container-type:inline-size;font-family:var(--sftp-font-family,inherit);font-size:12px;line-height:1.35;font-weight:400;background:var(--sftp-background,var(--background));color:var(--sftp-foreground,var(--foreground))}
.remote-header{display:flex;align-items:center;gap:8px;min-height:54px;padding:10px 16px;background:var(--sftp-surface,var(--surface));flex-shrink:0}
.remote-header .button{height:32px;min-height:32px;border:0;background:transparent;padding:0 8px;font-size:13px;gap:7px;white-space:nowrap;border-radius:7px;color:var(--sftp-foreground,var(--foreground))}
.remote-header .button:hover:not(:disabled){background:var(--sftp-hover,var(--muted))}
.remote-header svg{width:16px;height:16px}.remote-header .remote-location{width:auto;max-width:min(360px,calc(100% - 176px));min-width:0;flex:0 1 auto;justify-content:flex-start;gap:8px;transition:background .18s,color .18s;transform:none}.remote-location>span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.remote-location>svg:not(.location-chevron),.remote-location :deep(.system-icon){width:25px;height:25px;flex-shrink:0;border-radius:7px}.remote-location :deep(.system-icon img){width:17px;height:17px}.remote-location>.location-chevron{width:14px;height:14px;flex-shrink:0;color:var(--sftp-muted-foreground,var(--muted-foreground))}.remote-header .remote-location:active{background:var(--sftp-hover,var(--muted));transform:none}.remote-header .remote-location:focus-visible{background:var(--sftp-hover,var(--muted));outline:1px solid var(--ring);outline-offset:-1px}.remote-header-space{flex:1;min-width:0}.remote-header .remote-filter-toggle,.remote-header .remote-actions{flex-shrink:0}
.remote-navigation{display:flex;flex-direction:row;flex-wrap:nowrap;align-items:center;justify-content:flex-start;gap:6px;min-height:46px;padding:4px 14px;background:var(--sftp-surface,var(--surface));flex-shrink:0}.remote-navigation>.button{width:28px;height:32px;min-height:32px;flex-shrink:0;padding:0;border:0;background:transparent;color:var(--sftp-foreground,var(--foreground))}.remote-navigation>.button svg{width:18px;height:18px}.remote-navigation>.button:hover:not(:disabled){background:var(--sftp-hover,var(--muted))}
.remote-breadcrumb{display:flex;flex-direction:row;flex-wrap:nowrap;align-items:center;justify-content:flex-start;gap:5px;flex:1;min-width:0;overflow-x:auto;overflow-y:hidden;scrollbar-width:none;white-space:nowrap}.remote-breadcrumb>svg{width:12px;height:12px;color:var(--sftp-muted-foreground,var(--muted-foreground));flex-shrink:0}.remote-breadcrumb>button{display:inline-flex;align-items:center;gap:6px;width:auto;min-height:32px;flex-shrink:0;border-radius:5px;padding:3px 5px;color:var(--sftp-foreground,var(--foreground));font-size:13px;white-space:nowrap}.breadcrumb-segment{max-width:220px}.breadcrumb-segment>svg{width:20px;height:20px;flex-shrink:0;color:var(--sftp-folder,#70c8e8);fill:var(--sftp-folder,#70c8e8)}.breadcrumb-segment>span{min-width:0;overflow:hidden;text-overflow:ellipsis}.remote-breadcrumb>.breadcrumb-context:disabled{opacity:1;cursor:default}.remote-breadcrumb>.breadcrumb-edit{flex:1 0 32px;min-width:32px;padding:0}.remote-breadcrumb>.breadcrumb-segment:hover:not(:disabled){background:var(--sftp-hover,var(--muted))}.remote-breadcrumb>button:focus-visible{outline:1px solid var(--ring);outline-offset:-1px;background:var(--sftp-hover,var(--muted))}
.remote-path-editor{min-width:0;flex:1}.remote-path-editor :deep(.input){height:32px;font-size:13px;padding:3px 7px;color:var(--sftp-foreground,var(--foreground));background:var(--sftp-background,var(--background))}
.remote-filter{position:relative;display:flex;align-items:center;padding:5px 16px 12px;background:var(--sftp-surface,var(--surface));flex-shrink:0}.remote-filter>svg{position:absolute;left:27px;width:16px;height:16px;color:var(--sftp-muted-foreground,var(--muted-foreground))}.remote-filter :deep(.input){width:100%;padding-left:34px;padding-right:35px;border:0;background:var(--sftp-hover,var(--muted));color:var(--sftp-foreground,var(--foreground));height:34px;border-radius:8px}.remote-filter>.button{position:absolute;right:21px;border:0;background:transparent}
.remote-grid{flex:1;min-height:0;min-width:0;max-width:100%;overflow:auto;outline-offset:-2px;overscroll-behavior:contain}.remote-columns,.remote-row{display:grid;grid-template-columns:minmax(180px,1fr) 158px 92px 88px;align-items:center;width:max(100%,518px);min-width:518px}
.remote-grid.drop-active{outline:2px solid var(--sftp-selection,var(--primary));outline-offset:-2px;background:color-mix(in srgb,var(--sftp-selection,var(--primary)) 10%,var(--sftp-background,var(--background)))}
.remote-row.drop-target{box-shadow:inset 0 0 0 2px var(--sftp-selection,var(--primary));background:color-mix(in srgb,var(--sftp-selection,var(--primary)) 20%,var(--sftp-background,var(--background)))}
.remote-drop-hint{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.remote-columns{position:sticky;top:0;z-index:1;min-height:44px;background:var(--sftp-background,var(--background));border-bottom:1px solid var(--sftp-border,var(--border));font-size:12px;font-weight:600}.remote-columns>div{align-self:stretch;min-width:0;border-left:1px solid color-mix(in srgb,var(--sftp-border,var(--border)) 65%,transparent);display:flex;align-items:stretch}.remote-columns>div:first-child{border-left:0}.remote-columns button{display:flex;align-items:center;gap:5px;text-align:left;width:100%;min-width:0;min-height:43px;padding:0 12px;font-size:12px;font-weight:600;white-space:nowrap;border-radius:0}.remote-columns>div:first-child button{padding-left:20px}.remote-columns button:hover{background:var(--sftp-hover,var(--muted))}.remote-columns button:focus-visible{outline:1px solid var(--ring);outline-offset:-2px}.remote-columns button>span:first-child{flex:0 0 auto;white-space:nowrap}.remote-columns .sort-indicator{display:grid;place-items:center;flex:0 0 12px;width:12px;height:12px}.remote-columns .sort-indicator svg{display:block;width:12px;height:12px;flex-shrink:0;color:var(--sftp-muted-foreground,var(--muted-foreground))}
.remote-row{min-height:40px;padding:4px 0;cursor:default;user-select:none;font-size:12px}.remote-row>div{min-width:0;padding:0 12px;color:var(--sftp-muted-foreground,var(--muted-foreground));white-space:nowrap;overflow:hidden;text-overflow:ellipsis}.remote-row>div:first-child{padding-left:20px;color:var(--sftp-foreground,var(--foreground))}.remote-row:hover{background:var(--sftp-hover,var(--muted))}.remote-row.selected{background:var(--sftp-selection,var(--primary));color:var(--sftp-selection-foreground,var(--primary-foreground))}.remote-row.selected>div,.remote-row.selected small{color:var(--sftp-selection-foreground,var(--primary-foreground))}.remote-name{display:flex;align-items:center;gap:8px;min-width:0}.remote-name>svg,.remote-file-icon{width:24px;height:28px;flex-shrink:0}.remote-folder-icon,.remote-parent svg{color:var(--sftp-folder,#70c8e8);fill:var(--sftp-folder,#70c8e8)}.remote-name-text{display:flex;flex-direction:column;min-width:0;overflow:hidden;gap:0}.remote-name-text strong{font-size:12px;line-height:16px;font-weight:400;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.remote-name-text small{font-family:var(--sftp-font-family,inherit);font-size:10px;line-height:13px;font-weight:400;color:var(--sftp-muted-foreground,var(--muted-foreground))}.remote-file-icon{position:relative;display:flex;align-items:center;justify-content:center}.remote-file-icon>svg{width:23px;height:28px;color:var(--sftp-muted-foreground,var(--muted-foreground));fill:color-mix(in srgb,var(--sftp-foreground,var(--foreground)) 14%,transparent)}.remote-file-icon>small{position:absolute;bottom:3px;left:2px;right:2px;text-align:center;font:6px/1 sans-serif;text-transform:uppercase;color:var(--sftp-foreground,var(--foreground))}
.remote-parent{grid-template-columns:1fr;padding:0;min-height:40px}.remote-parent>button{display:flex;align-items:center;gap:8px;width:100%;height:40px;padding:0 20px;text-align:left;font-size:12px}.remote-parent svg{width:24px;height:24px}.remote-empty{padding:30px 18px;color:var(--sftp-muted-foreground,var(--muted-foreground));font-size:12px;text-align:center}.remote-empty .button{margin-top:10px}.remote-footer{display:flex;align-items:center;justify-content:space-between;padding:6px 16px;min-height:30px;font-size:11px;color:var(--sftp-muted-foreground,var(--muted-foreground));background:var(--sftp-surface,var(--surface));flex-shrink:0}
@container (max-width:560px){.remote-header{padding-inline:10px;gap:4px}.remote-header .button{padding-inline:6px}.remote-columns button,.remote-row>div{padding-inline:10px}.remote-columns>div:first-child button,.remote-row>div:first-child{padding-left:14px}.remote-parent>button{padding-inline:14px}}
@container (max-width:400px){.remote-header .button{font-size:12px;gap:4px}.remote-header .remote-location{max-width:calc(100% - 158px)}}
@media(max-width:540px){.remote-header .button,.remote-navigation>.button{min-width:44px;min-height:44px;height:44px}.remote-header{min-height:64px}.remote-breadcrumb>button{min-width:44px;min-height:44px}.remote-breadcrumb>.breadcrumb-edit{min-width:44px;flex-basis:44px}.remote-path-editor :deep(.input){height:44px;font-size:16px}.remote-filter :deep(.input){height:44px;font-size:16px}.remote-row{min-height:48px}.remote-parent>button{height:44px}}
.remote-header .remote-location,.remote-header .remote-actions{padding-inline:12px}
.remote-header .remote-actions>svg{width:14px;height:14px;flex-shrink:0}
</style>
