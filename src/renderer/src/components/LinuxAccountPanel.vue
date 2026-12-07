<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import ToolHeader from './operations/ToolHeader.vue'
import { accountToolNames } from './operations/accountToolNames'
import { ArrowRight, Copy, Eye, EyeOff } from '@lucide/vue'
import type { Host } from '../../../shared/model'
import { ROOT_SESSION_REQUIRED, initialSshPort, type LinuxAccountResult, validAccountSshPort, validLinuxUsername } from '../../../shared/linuxAccount'
import { credentialOption, matchesAccountKey, type CredentialMeta } from '../../../shared/vault'
import { securityState } from '../security'
import { notify } from '../tips'
import RootSessionNotice from './RootSessionNotice.vue'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import Select from './ui/Select.vue'

const props = defineProps<{ host: Host; sessionId: string; visible: boolean; vaultRevision?: number; shellRevision?: number }>()
const emit = defineEmits<{ back: []; openAccount: [username:string, port:number]; loginSaved:[username:string,port:number] }>()
const username = ref('devops'), rootPassword = ref(''), revealed = ref(false), sudo = ref(true), credentialIds = ref<string[]>([])
const isRoot = ref<boolean>()
const shellRoot = ref(false)
const existingMode = computed(() => isRoot.value === false && !result.value)
const enableExistingAdmin = ref(false)
const adminState = ref<'loading'|'enabled'|'disabled'|'unknown'>('loading')
const configured = ref('')
const permissionError = ref('')
const permissionRefresh = ref(0)
const checkingPermission = ref(false)
const permissionNotice = ref<HTMLElement>()
const proposedPort = ref(String(initialSshPort(props.host.port)))
const keys = ref<CredentialMeta[]>([]), loading = ref(false), busy = ref(false)
const error = ref(''), keyError = ref(''), result = ref<LinuxAccountResult>()
const targetUsername = computed(()=>existingMode.value ? props.host.username : username.value)
const availableKeys = computed(()=>keys.value.filter(key=>matchesAccountKey(key,targetUsername.value)))
const keyOptions = computed(() => availableKeys.value.map(credentialOption))
watch(availableKeys, available=>{
  credentialIds.value=credentialIds.value.filter(id=>available.some(key=>key.id===id))
}, {flush:'sync'})
const portValid = computed(() => /^\d+$/.test(proposedPort.value) && validAccountSshPort(Number(proposedPort.value), props.host.port))
const canInitialize = computed(() => isRoot.value === true && !permissionError.value && !busy.value && !loading.value && portValid.value
  && validLinuxUsername(username.value) && credentialIds.value.length > 0 && !!rootPassword.value)
const message = (e: unknown) => e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': Error: /, '') : '操作失败，请重试'

function generateRootPassword() {
  const bytes = crypto.getRandomValues(new Uint8Array(24))
  return btoa(String.fromCharCode(...bytes)).replaceAll('+','-').replaceAll('/','_') + 'a7!Q'
}
async function copyPassword() {
  if (securityState.locked || !rootPassword.value) return
  try { await navigator.clipboard.writeText(rootPassword.value); notify('root 密码已复制','success') }
  catch { notify('复制失败，可显示密码后手动复制','error') }
}
async function readAdminState(sessionId: string) {
  try {
    return await window.termdesk!.ssh.loginAccountAdminEnabled(sessionId) ? 'enabled' : 'disabled'
  } catch { return 'unknown' }
}

function refreshPermission() {
  if (!busy.value && !checkingPermission.value) permissionRefresh.value++
}

watch([() => props.visible, () => props.sessionId, permissionRefresh, () => securityState.locked], async ([visible, sessionId, refresh, locked], previous, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  if (!visible || locked || previous[1] !== sessionId) {
    isRoot.value = undefined
    shellRoot.value = false
    adminState.value = 'loading'
    enableExistingAdmin.value = false
    permissionError.value = ''
    configured.value = ''
  }
  checkingPermission.value = visible && !locked
  if (!visible || locked) return
  const revision = props.shellRevision
  try {
    const allowed = await window.termdesk!.ssh.isRootSession(sessionId)
    if (!current) return
    const [elevated, admin] = !allowed && !result.value
      ? await Promise.all([window.termdesk!.ssh.terminalAccountRoot(sessionId), readAdminState(sessionId)])
      : [false, 'loading'] as const
    if (!current) return

    isRoot.value = allowed
    shellRoot.value = elevated && props.shellRevision === revision
    adminState.value = admin
    if (admin !== 'disabled') enableExistingAdmin.value = false
    permissionError.value = ''
    if (refresh && previous[2] !== refresh) {
      const verified = allowed || shellRoot.value
      if (admin === 'unknown') {
        const terminal = verified ? '当前终端已取得 root 权限' : '当前终端尚未取得 root 权限'
        notify(terminal + '，未能读取 ' + props.host.username + ' 的提权配置。', 'info')
      } else {
        notify(verified ? '当前终端已取得 root 权限' : '请在当前终端提权后刷新', verified ? 'success' : 'info')
      }
    }
  } catch (e) {
    if (current) {
      isRoot.value ??= false
      permissionError.value = message(e)
    }
  } finally {
    if (current) checkingPermission.value = false
  }
}, { immediate: true })

watch(() => [props.visible, props.vaultRevision, securityState.locked], async (_, __, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  if (!props.visible || securityState.locked) { revealed.value = false; return }
  if (!busy.value && !result.value && !rootPassword.value) rootPassword.value = generateRootPassword()
  if (result.value) return
  loading.value = true
  keyError.value = ''
  try {
    const list = await window.termdesk!.vault.list(true)
    if (current) {
      keys.value = list
    }
  } catch (e) { if (current) { keys.value = []; credentialIds.value = []; keyError.value = message(e) } }
  finally { if (current) loading.value = false }
}, {immediate:true})
watch(() => securityState.locked, locked => { if (locked) { rootPassword.value = ''; revealed.value = false; shellRoot.value = false } }, {flush:'sync'})
watch(() => props.shellRevision, () => { shellRoot.value = false })

const canConfigure = computed(() => shellRoot.value && adminState.value !== 'loading' && !busy.value && !permissionError.value && !loading.value && credentialIds.value.length > 0)
async function configureExisting() {
  if (checkingPermission.value || !canConfigure.value) return
  busy.value = true
  configured.value = ''
  error.value = ''
  try {
    const ids = [...credentialIds.value]
    const includeAdmin = adminState.value === 'disabled' && enableExistingAdmin.value
    await window.termdesk!.ssh.configureLoginAccount(props.sessionId,props.host.username,ids,includeAdmin)
    configured.value = props.host.username+' 已配置 '+ids.length+' 把 SSH 公钥'+(includeAdmin || adminState.value==='enabled'?'及 sudo、su 权限。':'。')
    enableExistingAdmin.value = false
    adminState.value = await readAdminState(props.sessionId)
  } catch (e) { error.value = message(e) }
  finally { busy.value = false; shellRoot.value = false }
}

async function submit() {
  if (busy.value || checkingPermission.value || permissionError.value || isRoot.value !== true || (!result.value && !canInitialize.value)) return
  busy.value = true
  error.value = ''
  try {
    const api = window.termdesk?.ssh
    if (!api?.createAccount) throw new Error('请重启 TermDesk 以启用初始化账户')
    if (result.value?.pendingStep) result.value = await api.retryAccountKey(props.sessionId, result.value.username, '')
    else {
      const request = api.createAccount(props.sessionId, {username:username.value, port:Number(proposedPort.value), rootPassword:rootPassword.value, sudo:sudo.value, credentialIds:[...credentialIds.value]})
      rootPassword.value=''; revealed.value=false
      result.value = await request
    }
    if (result.value.port && (!result.value.pendingStep || result.value.pendingStep === 'finish')) {
      rootPassword.value = ''; revealed.value = false
      emit('loginSaved',result.value.username,result.value.port)
    }
  } catch (e) {
    const reason = message(e)
    if (!result.value && reason === ROOT_SESSION_REQUIRED) {
      isRoot.value = false
      shellRoot.value = false
      permissionRefresh.value++
      await nextTick()
      permissionNotice.value?.scrollIntoView({block:'nearest'})
    } else error.value = reason
  } finally {
    busy.value = false
    if (!securityState.locked && props.visible && !result.value && !rootPassword.value) rootPassword.value=generateRootPassword()
  }
}
async function enableSu() {
  if (busy.value || checkingPermission.value || permissionError.value || !isRoot.value) return
  busy.value = true
  error.value = ''
  try {
    await window.termdesk!.ssh.enableAccountSu(props.sessionId, username.value)
    notify(username.value+' 已启用 su','success')
  } catch (e) { error.value = message(e) }
  finally { busy.value = false }
}

function back() {
  if (busy.value) return
  if (result.value && !result.value.pendingStep) { proposedPort.value=String(initialSshPort(props.host.port)); username.value = 'devops'; rootPassword.value = ''; sudo.value = true; credentialIds.value = []; result.value = undefined }
  error.value = ''
  emit('back')
}
</script>
<template>
  <section class="terminal-tool-panel account-panel" :aria-label="accountToolNames.init">
    <ToolHeader :title="accountToolNames.init" refresh-label="刷新权限" :busy="busy" :refreshing="checkingPermission" @back="back" @refresh="refreshPermission"/>
    <p class="endpoint">{{ host.username }}@{{ host.address }}:{{ host.port }}</p>
    <div v-if="isRoot === false && !shellRoot && !configured" ref="permissionNotice">
      <RootSessionNotice/>
    </div>
    <p v-if="permissionError" role="alert">{{ permissionError }}</p>

    <form @submit.prevent="existingMode ? configureExisting() : !result && submit()">
      <template v-if="!result">
        <section>
          <h3>SSH 登录</h3>
          <div class="group">
            <div class="row">
              <span>SSH 端口</span>
              <div class="port-values">
                <span>{{ host.port }}</span>
                <template v-if="!existingMode">
                  <ArrowRight aria-hidden="true"/>
                  <Input v-model="proposedPort" label="新 SSH 端口" inputmode="numeric" autocomplete="off" :aria-invalid="!portValid" :disabled="busy"/>
                </template>
              </div>
            </div>
            <p v-if="!existingMode && !portValid" class="field-error" role="alert">请输入 20000–59999 的整数。</p>
            <label class="row"><span>用户名</span><span v-if="existingMode">{{ host.username }}</span><Input v-else v-model="username" label="用户名" required maxlength="32" autocomplete="off" :disabled="busy"/></label>
            <p v-if="!existingMode && username && !validLinuxUsername(username)" class="field-error" role="alert">用户名须以小写字母或下划线开头，可含数字和短横线。</p>
            <div class="row">
              <span>SSH 公钥</span>
              <Select wide-menu v-model:selected-values="credentialIds" label="SSH 公钥（可多选）" :options="keyOptions" :disabled="busy || loading || !keyOptions.length">
                <template #value><span>{{ loading ? '加载中…' : credentialIds.length ? '已选 '+credentialIds.length+' 把' : keyOptions.length ? '选择公钥' : '无匹配的公钥' }}</span></template>
              </Select>
            </div>
          </div>
          <p v-if="keyError" role="alert">{{ keyError }}</p>
        </section>
        <section>
          <h3>{{ existingMode ? host.username + ' 的管理员权限' : '管理员权限' }}</h3>
          <div v-if="isRoot === undefined || (existingMode && adminState !== 'disabled')" class="group row" role="status">
            <span>sudo 和 su<small>{{ isRoot === undefined || adminState === 'loading' ? '正在读取权限配置…' : adminState === 'enabled' ? '已启用，所选 SSH 密钥自动继承' : '未能读取提权配置，请刷新重试' }}</small></span>
          </div>
          <label v-else-if="existingMode" class="group row admin">
            <span>启用 sudo 和 su<small>所选 SSH 密钥均可用于提权</small></span>
            <input v-model="enableExistingAdmin" type="checkbox" role="switch" :disabled="busy || !credentialIds.length"/>
          </label>
          <label v-else class="group row admin">
            <span>允许 sudo 和 su<small>所选 SSH 密钥均可用于提权</small></span>
            <input v-model="sudo" type="checkbox" role="switch" :disabled="busy || !credentialIds.length"/>
          </label>
        </section>
      </template>
      <section v-if="!existingMode">
        <h3>root 新密码</h3>
        <div v-if="rootPassword" class="group secret">
          <Input v-model="rootPassword" label="root 新密码" :type="revealed ? 'text' : 'password'" readonly autocomplete="off" spellcheck="false"/>
          <Button variant="ghost" size="icon-sm" :aria-label="revealed ? '隐藏 root 密码' : '显示 root 密码'" :title="revealed ? '隐藏密码' : '显示密码'" @click="revealed=!revealed"><EyeOff v-if="revealed"/><Eye v-else/></Button>
          <Button variant="ghost" size="icon-sm" aria-label="复制 root 密码" title="复制密码" @click="copyPassword"><Copy/></Button>
        </div>
        <p class="hint">{{ result && (!result.pendingStep || result.pendingStep === 'finish') ? 'root 密码已更新并加密保存。可在主机管理中右键导出。' : '初始化会更新服务器的 root 密码。新密码仅加密保存到这台主机的记录中。' }}</p>
      </section>
      <div v-if="!result" class="actions">
        <Button v-if="existingMode" type="submit" variant="primary" :disabled="!canConfigure" :aria-disabled="checkingPermission || !canConfigure">{{ busy ? '正在配置…' : '应用账户配置' }}</Button>
        <p v-if="existingMode && shellRoot" class="hint">点击应用后，在当前 root 终端按回车执行。</p>
        <p v-if="configured" role="status">{{ configured }}</p>
        <Button v-if="!existingMode" type="submit" variant="primary" :disabled="!canInitialize" :aria-disabled="checkingPermission || !canInitialize">{{ busy ? '正在初始化…' : '初始化账户' }}</Button>
        <Button v-if="isRoot" variant="ghost" :disabled="busy || !!permissionError || !validLinuxUsername(username)" @click="enableSu">为已有账户启用 su</Button>
      </div>
    </form>
    <div v-if="result" class="account-result" role="status">
      <p v-if="result.port">新登录地址 · {{ result.username }}@{{ host.address }}:{{ result.port }} · SSH 公钥</p>
      <strong>{{ result.username }} 账户已创建</strong>
      <span>{{ result.sudo ? (result.pendingStep === 'sudo' || result.pendingStep === 'keys' ? 'sudo：待配置' : 'sudo：已配置') : 'sudo 权限：未授予' }}</span>
      <span>SSH 公钥：{{ result.keyStatus === 'installed' ? '已登记 '+result.credentialIds.length+' 把' : result.keyStatus === 'retry' ? '登记失败' : '已跳过' }}</span>
      <span v-if="result.pendingStep" role="alert">{{ {keys:'公钥登记未完成',sudo:'sudo 配置未完成',port:'新 SSH 监听尚未就绪',verify:'SSH 登录入口待验证',finish:'主机登录信息已保存，旧端口迁移待完成',root:'未确认 root 密码更新结果',save:'服务器 root 密码已更新，本地保存失败。请保留本会话，解锁后重试保存。'}[result.pendingStep] }} {{ result.detail }}</span>
      <Button v-if="result.pendingStep" :disabled="isRoot !== true || !!permissionError || busy" @click="submit">{{ busy ? '正在重试…' : '重试未完成步骤' }}</Button>
      <Button v-if="!result.pendingStep" variant="primary" @click="emit('openAccount', result.username, result.port!)">以 {{ result.username }} 打开新会话</Button>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
  </section>
</template>
<style scoped>
.account-panel { --primary:var(--connection-accent); --primary-foreground:var(--connection-accent-foreground); display:flex; flex-direction:column; gap:16px; padding:0 10px 16px; font-size:13px; }

p { margin:0; overflow-wrap:anywhere; }
.endpoint,.port-values { font:12px/1.6 ui-monospace,monospace; color:var(--muted-foreground); }
.account-panel form,.actions,.account-result { display:grid; gap:16px; }
h3 { font-size:12px; line-height:18px; margin:0 3px 5px; color:var(--muted-foreground); }
.group { background:var(--muted); border:1px solid var(--border); border-radius:10px; }
.row,.secret,.port-values { display:flex; align-items:center; }
.row { min-height:38px; padding:4px 9px; gap:8px; justify-content:space-between; color:var(--foreground); }
.row + .row { border-top:1px solid var(--border); }
.row :deep(.input) { width:98px; min-width:0; height:27px; min-height:0; border-radius:5px; padding:2px 7px; text-align:right; background:var(--surface); font-size:13px; }
.port-values { gap:7px; }
.port-values svg { width:13px; }
.port-values :deep(input) { width:70px; text-align:center; font-family:inherit; }
.port-values :deep([aria-invalid=true]) { border-color:var(--destructive); }
.row :deep(.termdesk-select-trigger) { justify-content:flex-end; color:var(--muted-foreground); background:transparent; border-color:transparent; padding-right:0; }
.field-error { padding:2px 9px 6px; }
.admin { cursor:pointer; min-height:48px; }
small,.hint { display:block; color:var(--muted-foreground); font-size:11px; line-height:1.6; }
.hint { margin:6px 3px 0; }
.admin input { appearance:none; position:relative; flex:none; width:30px; height:18px; margin:0 2px; border-radius:10px; background:var(--muted-foreground); cursor:pointer; }
.admin input:checked { background:var(--primary); }
.admin input::after { content:''; position:absolute; width:14px; height:14px; left:2px; top:2px; border-radius:50%; background:white; }
.admin input:checked::after { transform:translateX(12px); }
.admin input:focus-visible { outline:2px solid var(--ring); outline-offset:2px; }
.secret { padding:3px 4px 3px 8px; min-height:38px; }
.secret :deep(input) { flex:1; min-width:0; height:28px; padding:0; border:0; background:transparent; }
.secret .button { flex:none; }
.actions { gap:4px; }
.actions .button { width:100%; min-height:32px; height:auto; }
.actions .button.primary:disabled { background:var(--muted); border-color:var(--border); color:var(--muted-foreground); opacity:1; }
.account-result { gap:9px; }
.account-result strong { color:var(--foreground); }
p[role="alert"],.account-result [role="alert"] { color:var(--destructive); font-size:12px; }
</style>
