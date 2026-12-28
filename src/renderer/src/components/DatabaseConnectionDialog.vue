<script setup lang="ts">
import { ref } from 'vue'
import { Database } from '@lucide/vue'
import { engines, type Engine, type ConnectionInput, type ConnectionProfile } from '../../../shared/dataSources'
import Dialog from './ui/Dialog.vue'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import { notify } from '../tips'

const props = defineProps<{ profile?: ConnectionProfile; engine: Engine }>()
const emit = defineEmits<{close: []; saved:[profile:ConnectionProfile,connect:boolean]}>()
const engine = ref(props.engine)
const defaults = engines[engine.value]
const name = ref(props.profile?.name ?? '')
const host = ref(props.profile?.host ?? '127.0.0.1')
const port = ref(String(props.profile?.port ?? defaults.port))
const database = ref(props.profile?.database ?? defaults.database)
const user = ref(props.profile?.user ?? defaults.user)
const password = ref('')
const clear = ref(false)
const tls = ref(props.profile?.tls ?? false)
const busy = ref('')
function switchEngine(value:Engine) {
  if (engine.value === value) return
  engine.value = value
  port.value = String(engines[value].port)
  user.value = engines[value].user
  database.value = engines[value].database
  password.value = ''
}
async function submit(action:'test'|'save'|'connect') {
  const api = window.termdesk?.dataSources
  if (!api || busy.value) return
  const profile = props.profile
  const input:ConnectionInput = {
    id:profile?.id, revision:profile?.revision, engine:engine.value, host:host.value.trim(), port:Number(port.value),
    name:name.value.trim() || engines[engine.value].name+' · '+host.value.trim(), user:user.value.trim(),
    database:database.value.trim(), tls:tls.value,
    password:clear.value ? '' : profile?.hasPassword && !password.value ? undefined : password.value
  }
  busy.value = action
  try {
    if (action === 'test') {
      await api.test(input)
      notify('连接测试成功')
    } else {
      const saved = await api.save(input)
      password.value = ''
      emit('saved',saved,action === 'connect')
    }
  } catch(error) {
    notify((error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /,''),'error')
  } finally { busy.value = '' }
}
</script>

<template>
  <Dialog open :title="profile?'编辑连接':'新建连接'" :title-icon="Database" :busy="!!busy" @update:open="!$event && emit('close')">
    <form id="source-form" class="source-form" @submit.prevent="submit('connect')">
      <fieldset :disabled="!!busy">
        <div class="engines" role="group" aria-label="数据库类型">
          <button v-for="(item,id) in engines" :key="id" type="button" :aria-pressed="engine===id" @click="switchEngine(id)">{{item.name}}</button>
        </div>
        <label>连接名称<Input v-model="name" label="连接名称" :placeholder="engines[engine].name+' · '+host" maxlength="100"/></label>
        <div class="endpoint">
          <label>主机<Input v-model="host" label="主机" placeholder="主机名或 IP 地址" maxlength="253"/></label>
          <label>端口<Input v-model="port" label="端口" type="number" min="1" max="65535"/></label>
        </div>
        <label>{{engine==='redis'?'库编号':'数据库'}}<Input v-model="database" :label="engine==='redis'?'库编号':'数据库'" :placeholder="engine==='mysql'?'留空可浏览所有可见业务库':''" maxlength="128"/></label>
        <label>用户名<Input v-model="user" label="用户名" :placeholder="engine==='redis'?'默认用户可留空':''" autocomplete="off" maxlength="128"/></label>
        <label>密码<Input v-model="password" label="密码" type="password" autocomplete="new-password" :disabled="clear" :placeholder="profile?.hasPassword && !clear?'留空保留已存密码':'无密码可留空'" maxlength="4096"/></label>
        <div class="checks">
          <label><input v-model="tls" type="checkbox">使用 TLS 并验证证书</label>
          <label v-if="profile?.hasPassword"><input v-model="clear" type="checkbox">清除已存密码</label>
        </div>
        <small>连接信息随工作区加密保存。远程连接建议启用 TLS 并使用只读账号。</small>
        <small v-if="!profile">旧版客户端无法打开保存过数据库连接的工作区。如需回退，请先导出备份。</small>
      </fieldset>
    </form>
    <template #footer>
      <Button class="test" :disabled="!!busy" @click="submit('test')">{{busy==='test'?'测试中…':'测试连接'}}</Button>
      <Button :disabled="!!busy" @click="submit('save')">保存</Button>
      <Button variant="primary" :disabled="!!busy" form="source-form" type="submit">保存并连接</Button>
    </template>
  </Dialog>
</template>
<style scoped>
fieldset{border:0;margin:0;padding:0;min-width:0;display:grid;gap:14px}
.engines{display:flex;gap:4px;padding:4px;border-radius:9px;background:var(--control-background)}
.engines button{flex:1;font-size:12px;font-weight:550;padding:8px 4px;border-radius:6px}
.engines button[aria-pressed=true]{background:var(--card);color:var(--primary)}
label{display:grid;gap:6px;font-size:13px;min-width:0}
.endpoint{display:grid;grid-template-columns:minmax(0,1fr) 96px;gap:12px}
.checks,.checks label{display:flex;align-items:center;flex-wrap:wrap}
.checks{gap:12px;justify-content:space-between}
input[type=checkbox]{accent-color:var(--primary)}
small{font-size:12px;color:var(--muted-foreground);line-height:1.55}
.test{margin-right:auto}
</style>
