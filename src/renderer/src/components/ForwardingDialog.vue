<script setup lang="ts">
import { ref, watch, nextTick } from 'vue'
import { KeyRound } from '@lucide/vue'
import type { Host } from '../../../shared/model'
import type { ForwardingRequest } from '../../../shared/ssh'
import { notify } from '../tips'
import { errorText } from './operations/client'
import Dialog from './ui/Dialog.vue'
import Button from './ui/Button.vue'

const props=defineProps<{session:string;source:Host;request:ForwardingRequest;container?:HTMLElement;switching:boolean}>()
const emit=defineEmits<{disable:[];closeAutoFocus:[event:Event]}>()
const pin=ref(''),field=ref<HTMLInputElement>(),busy=ref(false)
const titles={confirm:'确认 SSH 登录',insert:'等待插入 YubiKey',pin:'输入 FIDO2 PIN',touch:'等待触摸 YubiKey'}
watch(()=>props.request.stage,async stage=>{
  pin.value=''
  if(stage==='pin'){await nextTick();field.value?.focus()}
},{immediate:true})
async function answer(action:'confirm'|'cancel'|'pin'){
  if(busy.value || props.switching)return
  busy.value=true
  try{
    const result=window.termdesk!.ssh.answerForwarding(props.session,props.request.requestId,action,action==='pin'?pin.value:undefined)
    pin.value=''
    await result
  }catch(error){notify(errorText(error),'error')}
  finally{busy.value=false}
}
</script>
<template>
  <Dialog :open="true" :container="container" :title-icon="KeyRound" :title="titles[request.stage]"
    description="硬件钥匙转发" @update:open="!$event && answer('cancel')" @close-auto-focus="emit('closeAutoFocus',$event)">
    <div class="form-stack">
      <dl>
        <dt>来自当前会话</dt><dd>{{source.username}}@{{source.address}}:{{source.port}}</dd>
        <dt>目标账号</dt><dd><bdi>{{request.username}}</bdi></dd>
        <dt>目标主机指纹</dt><dd>{{request.fingerprint}}</dd>
        <template v-if="request.matchedEndpoint">
          <dt>本地同指纹地址（仅供参考）</dt><dd>{{request.matchedEndpoint}}</dd>
        </template>
        <dt>硬件钥匙指纹</dt><dd>{{request.keyFingerprint}}</dd>
      </dl>
      <p v-if="request.stage==='confirm'">请通过可信渠道核对目标主机指纹和账号。仅允许你刚刚发起的登录。</p>
      <form :id="'forwarding-'+request.requestId" v-else-if="request.stage==='pin'" @submit.prevent="answer('pin')">
        <label>FIDO2 PIN<input ref="field" v-model="pin" class="input" type="password" maxlength="63" required autocomplete="off" spellcheck="false"/></label>
      </form>
      <p v-else role="status">{{request.stage==='insert'?'请插入本次登录使用的钥匙。':'请触摸钥匙上的金属触点。'}}</p>
      <div class="actions">
        <Button variant="ghost" :disabled="switching" @click="emit('disable')">关闭转发</Button>
        <Button :disabled="busy || switching" @click="answer('cancel')">取消</Button>
        <Button v-if="request.stage==='confirm'" variant="primary" :disabled="busy || switching" @click="answer('confirm')">允许本次登录</Button>
        <Button v-if="request.stage==='pin'" variant="primary" type="submit" :form="'forwarding-'+request.requestId" :disabled="busy || switching || !pin">验证</Button>
      </div>
    </div>
  </Dialog>
</template>
<style scoped>
dl,dd { margin:0; overflow-wrap:anywhere }
dt { color:var(--muted-foreground); font-size:12px; margin-bottom:3px }
dd { font:13px/1.5 'Source Code Pro',monospace }
dd+dt { margin-top:10px }
.actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:8px }
.actions > :first-child { margin-right:auto }
</style>
