<script setup lang="ts">
import {computed,nextTick,onMounted,onBeforeUnmount,ref,watch} from 'vue'
import type {OpsResponse} from '../../../../shared/operations'
import {read,errorText} from './client'
import {notify} from '../../tips'
import ToolHeader from './ToolHeader.vue'
import Button from '../ui/Button.vue'
import Select from '../ui/Select.vue'
const props=defineProps<{title:string;session:string;docker:boolean;supervisor:boolean;embedded?:boolean}>()
const emit=defineEmits<{back:[];refresh:[];configFile:[path:string]}>()
const services=ref<{name:string;state:string;config?:string}[]>([]),containers=ref<OpsResponse['containers']>([])
const query=ref(''),selected=ref(''),logs=ref<string[]>([]),details=ref(''),error=ref(''),loading=ref(true)
const output=ref<HTMLElement>()
const systemdStatus=ref<OpsResponse['services']['status']>(),installing=ref(false),installOutput=ref('')
const configPaths=ref<string[]>([]),configError=ref(''),configLoading=ref(false),listRevision=ref(0)
const range=ref(props.docker?'100':'15'),follow=ref(!props.docker)
let rev=0,disposed=false,timer:ReturnType<typeof setTimeout>,reading=false,pending=false
const rangeOptions=props.docker?[50,100,200].map(n=>({value:String(n),label:'最近 '+n+' 行'})):[15,60,1440].map(n=>({value:String(n),label:'最近 '+n+' 分钟'}))
const status:Record<string,string>={active:'运行中',inactive:'未运行',failed:'失败',activating:'启动中',RUNNING:'运行中',FATAL:'失败',BACKOFF:'启动失败',STARTING:'启动中',STOPPED:'已停止',EXITED:'已退出',STOPPING:'停止中'}
const entries=computed(()=>(props.docker?containers.value.map(c=>({...c,label:c.name,group:c.project})):services.value.map(s=>({id:s.name,label:s.name,state:status[s.state]??s.state,group:''}))).filter(r=>(r.label+' '+r.group).toLowerCase().includes(query.value.toLowerCase())))
function stateColor(state:string){
 if(/失败|^Exited|^Dead|unhealthy/.test(state))return 'error'
 if(/启动中|Restarting|Paused|starting/.test(state))return 'warning'
 if(/运行中|^Up/.test(state))return 'running'
 return ''
}
async function list(){
  loading.value=true;error.value=''
  systemdStatus.value=undefined
  try{
    if(props.docker)containers.value=await read(props.session,'containers')
    else if(props.supervisor)services.value=await read(props.session,'supervisorServices')
    else {
      const result=await read(props.session,'services')
      services.value=result.rows
      systemdStatus.value=result.status
    }
    listRevision.value++
    const items=props.docker?containers.value.map(c=>c.id):services.value.map(s=>s.name)
    if(!items.includes(selected.value))selected.value=items[0]??''
  }catch(e){selected.value='';services.value=[];containers.value=[];error.value=errorText(e)}finally{loading.value=false}
}
async function installSystemd(){
  if(installing.value||systemdStatus.value!=='missing')return
  installing.value=true;installOutput.value=''
  const unsubscribe=window.termdesk?.ssh?.onEvent(event=>{
    if(!disposed && event.id===props.session && event.type==='software-install-output')
      installOutput.value=(installOutput.value+event.text).slice(-8192)
  })
  try{
    const catalog=await read(props.session,'softwareVersions',{product:'systemd'})
    if(disposed)return
    const choice=catalog.choices.find(item=>item.preferred)
    if(catalog.installed.systemd)throw new Error('systemd 软件包已安装，请检查远端的 systemctl 文件')
    if(!choice||choice.action!=='install')throw new Error(catalog.reason||'官方软件源没有可安装的默认 systemd 版本')
    await read(props.session,'softwareInstall',{product:'systemd',manager:catalog.manager,choice})
    notify('systemd 软件包已安装')
  }catch(e){notify(errorText(e),'error')}
  finally{unsubscribe?.();if(!disposed)await list();installing.value=false}
}
async function update(){
  clearTimeout(timer)
  if(disposed||props.supervisor||!selected.value)return
  if(reading){pending=true;return}
  const version=rev
  reading=true
  try{
    let lines:string[],detail=''
    if(props.docker){
      const info=await read(props.session,'logs',{id:selected.value,lines:Number(range.value)})
      lines=info.lines;detail=(containers.value.find(c=>c.id===selected.value)?.image??'')+' · 退出码 '+info.exit+' · 已重启 '+info.restarts+' 次'
    }else lines=await read(props.session,'journal',{unit:selected.value,minutes:Number(range.value)})
    if(!disposed&&version===rev){
      const pre=output.value
      const atEnd=!pre||pre.scrollTop+pre.clientHeight>=pre.scrollHeight-8
      logs.value=lines;details.value=detail;error.value=''
      if(atEnd){await nextTick();if(output.value)output.value.scrollTop=output.value.scrollHeight}
    }
  }catch(e){if(!disposed&&version===rev)error.value=errorText(e)}
  finally{
    reading=false
    if(!disposed&&pending){pending=false;void update()}
    else if(!disposed&&follow.value)timer=setTimeout(update,2000)
  }
}
watch([selected,listRevision],async([unit],_,onCleanup)=>{
  let current=true
  onCleanup(()=>{current=false})
  configPaths.value=[];configError.value='';configLoading.value=false
  if(!unit||props.docker)return
  if(props.supervisor){
    const path=services.value.find(service=>service.name===unit)?.config
    if(path)configPaths.value=[path]
    return
  }
  configLoading.value=true
  try{
    const paths=await read(props.session,'unitConfig',{unit})
    if(current)configPaths.value=paths
  }catch(e){if(current)configError.value=errorText(e)}
  finally{if(current)configLoading.value=false}
})
watch([selected,range],()=>{rev++;logs.value=[];details.value='';void update()})
watch(follow,v=>{if(v)void update();else clearTimeout(timer)})
onMounted(list);onBeforeUnmount(()=>{disposed=true;rev++;clearTimeout(timer)})
</script>
<template>
 <ToolHeader v-if="!embedded" :title="title" refresh-label="刷新列表" :refreshing="loading" :busy="installing" @back="emit('back')" @refresh="emit('refresh');list()"/>
 <template v-if="systemdStatus==='missing'">
   <p class="op-note">远端缺少 systemctl，可安装 systemd 软件包。管理服务还需要以 systemd 作为 PID 1 启动。</p>
   <Button size="sm" variant="primary" :disabled="installing" @click="installSystemd">{{installing?'正在安装…':'安装 systemd'}}</Button>
   <pre v-if="installOutput" class="op-log" aria-label="安装输出">{{installOutput.trimEnd()}}</pre>
 </template>
 <p v-else-if="systemdStatus==='inactive'" class="op-note">已检测到 systemctl。请以 systemd 作为 PID 1 启动此环境，再刷新服务列表。</p>
 <template v-else>
 <input v-model="query" class="input" :placeholder="docker?'搜索项目或容器':supervisor?'搜索 Supervisor 服务':'搜索 systemd 服务'" aria-label="筛选列表"/>
 <div class="op-caption"><strong>{{docker?(embedded?'容器':'Compose 项目'):supervisor?'受管进程':'服务'}}</strong></div>
 <div class="op-box op-scroll"><template v-for="(item,index) in entries" :key="item.id"><h4 v-if="docker&&item.group!==entries[index-1]?.group">{{item.group}}</h4>
 <button class="op-row" :class="{chosen:selected===item.id}" @click="selected=item.id"><span>{{item.label}}</span><small class="op-state" :class="stateColor(item.state)">{{item.state}}</small></button></template>
 <p v-if="!entries.length&&!error" class="op-note">{{loading?'正在读取…':supervisor&&!query?'暂无受管进程':'没有匹配的记录'}}</p></div>
 <p v-if="error" class="op-error" role="status">{{error}}</p>
 <template v-if="selected"><h3>{{entries.find(r=>r.id===selected)?.label??selected}}</h3><p v-if="details" class="op-note">{{details}}</p>
 <template v-if="!docker"><h3>服务配置文件</h3>
 <div v-if="configPaths.length" class="op-box"><button v-for="configPath in configPaths" :key="configPath" class="op-row" type="button" :aria-label="'在 SFTP 中查看 '+configPath" @click="emit('configFile',configPath)"><span>{{configPath}}</span><small>SFTP 查看</small></button></div>
 <p v-else :class="configError?'op-error':'op-note'" role="status">{{configError||(configLoading?'正在读取配置路径…':'未找到此服务的配置文件')}}</p></template>
 <div v-if="!supervisor" class="op-actions"><Select v-model="range" :options="rangeOptions" label="日志范围"/><Button size="sm" @click="follow=!follow">{{follow?'暂停跟踪':'开始跟踪'}}</Button></div>
 <pre v-if="!supervisor" ref="output" class="op-log">{{logs.join('\n')||'暂无日志'}}</pre></template>
 </template>
</template>
