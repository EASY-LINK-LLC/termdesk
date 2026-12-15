<script setup lang="ts">
import ActionTip from './ui/ActionTip.vue'
import {computed,onBeforeUnmount,onDeactivated,onMounted,ref,watch} from 'vue'
import {Eye,EyeOff,HardDrive,TriangleAlert} from '@lucide/vue'
import type {VmrackApi,VmrackDetail,ReinstallInput} from '../../../shared/vmrack'
import {generateServerPassword,validServerPassword,type CatalogOption} from '../../../shared/vmrackPurchase'
import {securityState} from '../security'
import {notify} from '../tips'
import {errorText} from './operations/client'
import Button from './ui/Button.vue'
import Dialog from './ui/Dialog.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import VmrackImagePicker from './VmrackImagePicker.vue'

const props=defineProps<{api:VmrackApi;revision:string;account:string;server:Pick<VmrackDetail,'serverId'|'name'|'address'>;metal?:boolean}>()
const emit=defineEmits<{close:[];submitted:[]}>()
const scope=[props.revision,props.account] as const
const images=ref<CatalogOption[]>([]),keys=ref<CatalogOption[]>([])
const loading=ref(false),failed=ref(false),busy=ref(false)
const imageId=ref(''),keyId=ref(''),mode=ref<'password'|'key'>('password')
const password=ref(''),revealed=ref(false),acknowledged=ref(false)
const image=computed(()=>images.value.find(i=>i.value===imageId.value))
const ready=computed(()=>!busy.value&&!loading.value&&image.value&&acknowledged.value&&
  (mode.value==='password'?validServerPassword(password.value):keys.value.some(k=>k.value===keyId.value)))
let alive=true
function clear(){
  password.value='';revealed.value=false;keyId.value='';acknowledged.value=false
}
function close(){
  if(!alive)return
  alive=false;clear();emit('close')
}
async function load(which:'vpsImages'|'keys'){
  if(loading.value||busy.value)return
  const rows=which==='keys'?keys:images
  loading.value=true;failed.value=false;rows.value=[]
  try{
    const result=await props.api.catalog(...scope,props.metal&&which==='vpsImages'?'metalImages':which)
    if(alive)rows.value=result
  }catch(e){if(alive){failed.value=true;notify(errorText(e),'error')}}
  finally{loading.value=false}
}
function switchMode(next:'password'|'key'){
  if(next===mode.value||busy.value||loading.value)return
  clear();mode.value=next;failed.value=false
  if(next==='key')void load('keys')
}
async function submit(){
  if(!ready.value||!alive)return
  busy.value=true
  try{
    const input:ReinstallInput=mode.value==='password'?{mode:'password',imageId:imageId.value,password:password.value}
      :{mode:'key',imageId:imageId.value,keyId:keyId.value}
    const submitted=await (props.metal?props.api.metalReinstall:props.api.reinstall)(...scope,props.server.serverId,input)
    if(!alive||!submitted)return
    clear()
    notify('重装系统指令已提交','info')
    emit('submitted')
  }catch(e){if(alive)notify(errorText(e),'error')}
  finally{busy.value=false;acknowledged.value=false}
}
watch([imageId,keyId,password],()=>{acknowledged.value=false},{flush:'sync'})
watch(()=>securityState.locked,locked=>{if(locked)close()},{flush:'sync'})
onMounted(()=>load('vpsImages'))
onDeactivated(close)
onBeforeUnmount(()=>{alive=false;clear()})
</script>
<template>
  <Dialog open wide :busy="busy" :title-icon="HardDrive" title="重装系统" :description="[server.name,server.address,server.serverId].filter(Boolean).join(' · ')" @update:open="!$event&&close()">
    <div class="warning"><TriangleAlert/><div><strong>{{metal?'裸金属重装可能清空本地磁盘并中断服务':'重装将清空系统盘并中断服务'}}</strong><p>请先备份重要数据。重装后的登录凭据不会自动写入本地主机库。</p></div></div>
    <h3>选择系统镜像</h3>
    <div v-if="!images.length" class="row" role="status">
      {{loading?'正在读取镜像…':failed?'读取镜像失败':'当前地域暂无可用镜像'}}
      <Button v-if="!loading" size="sm" @click="load('vpsImages')">重新读取镜像</Button>
    </div>
    <template v-else>
      <VmrackImagePicker :images="images" :value="imageId" compact :disabled="busy" @select="imageId=$event"/>
      <div class="login">
        <div class="row">
          <h3>重装后登录方式</h3>
          <Button v-for="m in (['password','key'] as const)" :key="m" size="sm" :aria-pressed="mode===m" :variant="mode===m?'primary':'outline'" :disabled="busy||loading" @click="switchMode(m)">{{m==='password'?'密码':'SSH 密钥'}}</Button>
        </div>
        <template v-if="mode==='password'">
          <div class="row">
            <div class="password-input">
              <Input v-model="password" label="重装后登录密码" :type="revealed?'text':'password'" maxlength="64" autocomplete="new-password" placeholder="输入重装后的登录密码" :disabled="busy"/>
              <ActionTip :label="revealed?'隐藏密码':'显示密码'"><PasswordVisibilityButton size="icon-sm" :aria-label="revealed?'隐藏密码':'显示密码'" :disabled="busy" @click="revealed=!revealed"><component :is="revealed?EyeOff:Eye"/></PasswordVisibilityButton></ActionTip>
            </div>
            <Button size="sm" :disabled="busy" @click="password=generateServerPassword()">生成随机密码</Button>
          </div>
          <small :class="{error:password&&!validServerPassword(password)}">8 至 64 位，大小写字母、数字和特殊字符至少包含三类，不含空格。请自行保存密码。</small>
        </template>
        <Select v-else-if="keys.length" v-model="keyId" :options="keys.map(k=>({value:k.value,label:k.label+' · '+k.value}))" label="重装后 SSH 密钥" placeholder="选择当前账号的 SSH 密钥" :disabled="busy"/>
        <div v-else class="row" role="status">
          {{loading?'正在读取 SSH 密钥…':failed?'读取 SSH 密钥失败':'请先在 SSH 密钥页导入公钥。'}}
          <Button v-if="!loading" size="sm" @click="load('keys')">重新读取密钥</Button>
        </div>
      </div>
      <label class="ack"><input v-model="acknowledged" type="checkbox" :disabled="busy"/>{{metal?'我已备份所有磁盘数据，确认重装裸金属。':'我已确认系统盘上的所有数据将被清除。'}}</label>
    </template>
    <template #footer>
      <span class="target" :title="image?.label">{{image?.label||'未选择镜像'}}</span>
      <Button :disabled="busy" @click="close">取消</Button>
      <Button variant="destructive" :disabled="!ready" @click="submit">核对并重装</Button>
    </template>
  </Dialog>
</template>
<style scoped>
.row,.ack,.warning{display:flex;align-items:center;gap:10px}
.warning{padding:12px 14px;align-items:flex-start;background:color-mix(in srgb,var(--destructive) 8%,transparent);color:var(--destructive);border-radius:8px}
.warning svg{width:18px;height:18px;flex:none}p{margin:4px 0 0}p,small,.target{color:var(--muted-foreground);font-size:12px}
h3{font-size:14px;margin:18px 0 10px}.row h3{margin:0 auto 0 0}
.login{display:grid;gap:10px;margin:16px 0;padding:16px 0;border-block:1px solid var(--toolbar-divider)}
.password-input{position:relative;min-width:0;flex:1}.password-input .input{padding-right:42px;width:100%}
.password-input .button{position:absolute;right:4px;top:50%;transform:translateY(-50%)}.password-input svg{width:16px;height:16px}
.error{color:var(--destructive)}.ack{cursor:pointer;gap:7px}.target{margin-right:auto;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
</style>
