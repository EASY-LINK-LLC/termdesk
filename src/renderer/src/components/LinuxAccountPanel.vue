<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import AccountAuthorizedKeys from './AccountAuthorizedKeys.vue'
import ToolHeader from './operations/ToolHeader.vue'
import { accountToolNames } from './operations/accountToolNames'
import { ArrowRight, Copy, Eye, EyeOff } from '@lucide/vue'
import type { Host } from '../../../shared/model'
import { ROOT_SESSION_REQUIRED, initialSshPort, type LinuxAccountResult, validAccountSshPort, validLinuxUsername } from '../../../shared/linuxAccount'
import { accountLoginKeys, credentialOption, matchesAccountKey, type CredentialMeta } from '../../../shared/vault'
import { securityState } from '../security'
import { notify } from '../tips'
import RootSessionNotice from './RootSessionNotice.vue'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import Select from './ui/Select.vue'

const props = defineProps<{ host: Host; sessionId: string; visible: boolean; vaultRevision?: number; shellRevision?: number }>()
const emit = defineEmits<{ back: []; openAccount: [username:string, port:number, credentialId?:string]; portSaved:[port:number,finished:boolean]; loginSaved:[username:string,port:number,finished:boolean] }>()
const username = ref('devops'), rootPassword = ref(''), revealed = ref(false), sudo = ref(true), credentialIds = ref<string[]>([])
const initializing = ref(true)
const directRoot = ref<boolean>()
const shellRoot = ref(false)
const existingMode = computed(() => !initializing.value && username.value === props.host.username)

const adminState = ref<'loading'|'enabled'|'disabled'|'unknown'>('loading')
const keyRefresh = ref(0)
let silentRefresh = -1
const permissionError = ref('')
const permissionRefresh = ref(0)
const checkingPermission = ref(false)
const permissionNotice = ref<HTMLElement>()
const proposedPort = ref(String(initialSshPort(props.host.port)))
const changingPort = computed(() => Number(proposedPort.value) !== props.host.port)
const portOnly = computed(() => existingMode.value && changingPort.value)
const verificationId = ref('')
const keys = ref<CredentialMeta[]>([]), loading = ref(false), busy = ref(false)
const keyError = ref(''), result = ref<LinuxAccountResult>()
const availableKeys = computed(()=>keys.value.filter(key=>matchesAccountKey(key,username.value)))
const verificationOptions = computed(()=>keys.value.filter(key=>key.kind===props.host.auth &&
  (key.username===props.host.username || key.hosts.some(host=>host.id===props.host.id))).map(credentialOption))
watch(verificationOptions, options=>{
  if (!options.some(option=>option.value===verificationId.value)) {
    const bound=keys.value.find(key=>key.hosts.some(host=>host.id===props.host.id && host.primary!==false))
    verificationId.value=options.find(option=>option.value===bound?.id)?.value ?? (options.length===1?options[0].value:'')
  }
})
const keyOptions = computed(() => availableKeys.value.map(credentialOption))
watch(username, () => { if (!initializing.value) sudo.value = false })
watch(availableKeys, available=>{
  credentialIds.value=credentialIds.value.filter(id=>available.some(key=>key.id===id))
}, {flush:'sync'})
const portValid = computed(() => /^\d+$/.test(proposedPort.value) && validAccountSshPort(Number(proposedPort.value), props.host.port))
const canEdit = computed(() => !permissionError.value && shellRoot.value)
const canSubmit = computed(() => canEdit.value && !checkingPermission.value && !busy.value)
const canApply = computed(() => canSubmit.value && !loading.value && portValid.value
  && (portOnly.value ? !!verificationId.value : !existingMode.value && validLinuxUsername(username.value)
    && username.value !== 'root' && credentialIds.value.length > 0 && (!initializing.value || !!rootPassword.value)))
const retryPort = computed(() => directRoot.value === false && result.value?.pendingStep === 'port')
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
  if (!busy.value && !checkingPermission.value) { permissionRefresh.value++; keyRefresh.value++ }
}

function recheckAfterApply() {
  shellRoot.value = false
  silentRefresh = ++permissionRefresh.value
}

watch([() => props.visible, () => props.sessionId, permissionRefresh, () => securityState.locked, initializing], async ([visible, sessionId, refresh, locked], previous, onCleanup) => {
  let current = true
  onCleanup(() => { current = false })
  if (!visible || locked || previous[1] !== sessionId) {
    directRoot.value = undefined
    shellRoot.value = false
    adminState.value = 'loading'
    permissionError.value = ''
  }
  checkingPermission.value = visible && !locked
  if (!visible || locked) return
  const revision = props.shellRevision
  try {
    const allowed = await window.termdesk!.ssh.isRootSession(sessionId)
    if (!current) return
    const [elevated, admin] = await Promise.all([
      window.termdesk!.ssh.terminalAccountRoot(sessionId),
      !initializing.value && !result.value ? readAdminState(sessionId) : 'loading' as const
    ])
    if (!current) return
    directRoot.value = allowed
    shellRoot.value = elevated && props.shellRevision === revision
    adminState.value = admin
    permissionError.value = ''
    if (refresh && previous[2] !== refresh && refresh !== silentRefresh) {
      const verified = shellRoot.value
      if (admin === 'unknown') {
        const terminal = verified ? '当前终端已取得 root 权限' : '当前终端尚未取得 root 权限'
        notify(terminal + '，未能读取 ' + props.host.username + ' 的提权配置。', 'info')
      } else {
        notify(verified ? '当前终端已取得 root 权限' : '请在当前终端提权后刷新', verified ? 'success' : 'info')
      }
    }
  } catch (e) {
    if (current) {
      directRoot.value ??= false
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
watch([initializing, shellRoot, () => props.visible, () => securityState.locked], ([init, elevated, visible, locked]) => {
  if (!elevated) revealed.value=false
  if (init && elevated && visible && !locked && !busy.value && !result.value && !rootPassword.value) rootPassword.value = generateRootPassword()
})
watch(() => securityState.locked, locked => { if (locked) { rootPassword.value = ''; revealed.value = false; shellRoot.value = false } }, {flush:'sync'})
watch(() => props.shellRevision, () => { shellRoot.value = false })

async function submit() {
  if (!canSubmit.value || (result.value ? !result.value.pendingStep || (retryPort.value && !portValid.value) : !canApply.value)) return
  const initialize = initializing.value
  busy.value = true
  try {
    const api = window.termdesk?.ssh
    if (!api?.createAccount) throw new Error('请重启 TermDesk 后再配置安全登录')
    const port=Number(proposedPort.value)
    if (result.value?.pendingStep) {
      result.value = await api.retryAccountKey(props.sessionId, result.value.username, '',retryPort.value ? port : undefined)
    } else if (portOnly.value) {
      result.value = await api.createAccount(props.sessionId,{mode:'port',username:props.host.username,port,sudo:false,credentialId:verificationId.value})
    } else {
      const account = {username:username.value, port, sudo:sudo.value, credentialIds:[...credentialIds.value]}
      const request = api.createAccount(props.sessionId, initialize
        ? {...account, rootPassword:rootPassword.value}
        : {...account, mode:'terminal'})
      rootPassword.value=''; revealed.value=false
      result.value = await request
    }
    if (result.value.port && (!result.value.pendingStep || result.value.pendingStep === 'finish')) {
      if (initialize) emit('loginSaved',result.value.username,result.value.port,!result.value.pendingStep)
      else if (result.value.port!==props.host.port) emit('portSaved',result.value.port,!result.value.pendingStep)
    }
  } catch (e) {
    const reason = message(e)
    if (!result.value && reason === ROOT_SESSION_REQUIRED) {
      shellRoot.value = false
      await nextTick()
      permissionNotice.value?.scrollIntoView({block:'nearest'})
    } else notify(reason,'error')
  } finally {
    busy.value = false
    if (!result.value || result.value.pendingStep) recheckAfterApply()
    if (initialize && !securityState.locked && props.visible && !result.value && !rootPassword.value) rootPassword.value=generateRootPassword()
  }
}
async function enableSu() {
  if (!canSubmit.value || !directRoot.value) return
  busy.value = true
  try {
    await window.termdesk!.ssh.enableAccountSu(props.sessionId, username.value)
    notify(username.value+' 已启用 su','success')
  } catch (e) { notify(message(e),'error') }
  finally { busy.value = false }
}

function resetForm(initialize:boolean) {
  initializing.value=initialize
  revealed.value=false
  proposedPort.value=String(initialize ? initialSshPort(props.host.port) : props.host.port)
  username.value = initialize ? 'devops' : props.host.username
  rootPassword.value = ''
  sudo.value = initialize
  credentialIds.value = []
  result.value = undefined
}

function openCreatedAccount() {
  const account = result.value
  if (!account?.port || account.pendingStep) return
  emit('openAccount',account.username,account.port,initializing.value ? undefined : accountLoginKeys(account.credentialIds)[0])
}

function back() {
  if (busy.value) return
  if (!result.value?.pendingStep) resetForm(true)
  emit('back')
}
</script>
<template>
  <section class="terminal-tool-panel account-panel" :aria-label="accountToolNames.init">
    <ToolHeader :title="accountToolNames.init" refresh-label="刷新权限" :busy="busy" :refreshing="checkingPermission" @back="back" @refresh="refreshPermission"/>
    <p class="endpoint">{{ host.username }}@{{ host.address }}:{{ host.port }}</p>
    <div v-if="directRoot !== undefined && !shellRoot && (!result || result.pendingStep)" ref="permissionNotice">
      <RootSessionNotice/>
    </div>
    <p v-if="permissionError" role="alert">{{ permissionError }}</p>

    <div v-if="directRoot===undefined" class="group row" role="status">正在读取权限配置…</div>
    <form v-else @submit.prevent="!result && submit()">
      <template v-if="!result">
        <div v-if="directRoot===false" class="account-modes" role="group" aria-label="账户操作">
          <button type="button" :aria-pressed="initializing" :disabled="busy" @click="!initializing && resetForm(true)">初始化</button>
          <button type="button" :aria-pressed="!initializing" :disabled="busy" @click="initializing && resetForm(false)">管理登录账户</button>
        </div>
        <section>
          <h3>SSH 登录</h3>
          <div class="group">
            <div class="row">
              <span>SSH 端口</span>
              <div class="port-values">
                <span>{{ host.port }}</span>
                <template v-if="initializing || shellRoot || changingPort">
                  <ArrowRight aria-hidden="true"/>
                  <Input v-model="proposedPort" label="新 SSH 端口" inputmode="numeric" autocomplete="off" :aria-invalid="!portValid" :disabled="busy || !canEdit"/>
                </template>
              </div>
            </div>
            <p v-if="!portValid" class="field-error" role="alert">请输入 20000–59999 的整数。</p>
            <label class="row"><span>用户名</span><Input v-if="initializing || shellRoot || !existingMode" v-model="username" label="用户名" required maxlength="32" autocomplete="off" :disabled="busy || !canEdit"/><span v-else>{{ host.username }}</span></label>
            <p v-if="!existingMode && username && !validLinuxUsername(username)" class="field-error" role="alert">用户名须以小写字母或下划线开头，可含数字和短横线。</p>
            <p v-if="!existingMode && username==='root'" class="field-error" role="alert">请填写普通账户的用户名。</p>
            <div v-if="portOnly && portValid" class="row">
              <span>登录验证</span>
              <Select v-model="verificationId" wide-menu label="新端口验证凭据" :options="verificationOptions" :disabled="busy || !canEdit || loading || !verificationOptions.length" placeholder="选择凭据"/>
            </div>
            <div v-if="!existingMode" class="row">
              <span>SSH 公钥</span>
              <Select wide-menu v-model:selected-values="credentialIds" label="SSH 公钥（可多选）" :options="keyOptions" :disabled="busy || !canEdit || loading || !keyOptions.length">
                <template #value><span>{{ loading ? '加载中…' : credentialIds.length ? '已选 '+credentialIds.length+' 把' : keyOptions.length ? '选择公钥' : '无匹配的公钥' }}</span></template>
              </Select>
            </div>
          </div>
          <p v-if="changingPort && portValid" class="hint">更改 SSH 端口会影响服务器上的所有账户。请先放行 {{ proposedPort }} 端口，验证新端口登录成功后才会关闭旧端口。</p>
          <p v-if="portOnly && portValid && !loading && !keyError && !verificationOptions.length" class="hint">请先在密钥管理中登记 {{ host.username }} 的{{ host.auth==='key' ? '登录密钥' : '登录密码' }}，用于验证新端口。</p>
          <p v-if="!initializing && shellRoot && existingMode && !changingPort" class="hint">输入新用户名可创建账户，也可单独修改 SSH 端口。</p>
          <div v-if="!initializing && !existingMode" class="hint">
            创建新账户会保留原登录账户和 root 密码。
            <button type="button" class="restore" :disabled="busy" @click="resetForm(false)">返回管理 {{ host.username }}</button>
          </div>
          <p v-if="!existingMode && validLinuxUsername(username) && username!=='root' && !keyError && !loading && !keyOptions.length" class="hint">请先在密钥管理中登记用户名为 {{ username }} 的 SSH 密钥或 YubiKey。</p>
          <p v-if="keyError" role="alert">{{ keyError }}</p>
        </section>
        <div v-if="existingMode" v-show="!portOnly">
          <AccountAuthorizedKeys :session="sessionId" :username="host.username" :endpoint="host.username+'@'+host.address+':'+host.port" :visible="visible&&!securityState.locked" :refresh="keyRefresh" :permitted="shellRoot&&!permissionError" :checking="checkingPermission" :admin="adminState" :keys="availableKeys" :keys-loading="loading" @busy="busy=$event" @settled="recheckAfterApply"/>
        </div>
        <section v-else>
          <h3>管理员权限</h3>
          <label class="group row admin">
            <span>允许 sudo 和 su<small>所选 SSH 密钥均可用于提权</small></span>
            <input v-model="sudo" type="checkbox" role="switch" :disabled="busy || !canEdit || !credentialIds.length"/>
          </label>
        </section>
      </template>
      <section v-if="initializing && (shellRoot || result)">
        <h3>root 新密码</h3>
        <div v-if="rootPassword" class="group secret">
          <Input v-model="rootPassword" label="root 新密码" :type="revealed ? 'text' : 'password'" readonly autocomplete="off" spellcheck="false"/>
          <PasswordVisibilityButton size="icon-sm" :aria-label="revealed ? '隐藏 root 密码' : '显示 root 密码'" :title="revealed ? '隐藏密码' : '显示密码'" @click="revealed=!revealed"><EyeOff v-if="revealed"/><Eye v-else/></PasswordVisibilityButton>
          <Button variant="ghost" size="icon-sm" aria-label="复制 root 密码" title="复制密码" @click="copyPassword"><Copy/></Button>
        </div>
        <p class="hint">{{ result && (!result.pendingStep || result.pendingStep === 'finish') ? 'root 密码已更新并加密保存。可在主机管理中右键导出。' : '初始化会更新服务器的 root 密码，并将主机库登录账户切换为新账户。新密码加密保存在主机记录中。' }}</p>
      </section>
      <div v-if="!result && (!existingMode || portOnly)" class="actions">
        <Button type="submit" variant="primary" :disabled="!canApply">{{ busy ? '正在配置…' : initializing ? accountToolNames.init : portOnly ? '修改 SSH 端口' : changingPort ? '创建账户并修改 SSH 端口' : '创建新账户' }}</Button>
        <Button v-if="portOnly" variant="ghost" :disabled="busy" @click="proposedPort=String(host.port)">保留当前端口</Button>
        <Button v-if="directRoot" variant="ghost" :disabled="!canSubmit || !validLinuxUsername(username)" @click="enableSu">为已有账户启用 su</Button>
      </div>
    </form>
    <div v-if="result" class="account-result" role="status">
      <p v-if="result.port">{{ result.pendingStep ? '目标登录地址' : '新登录地址' }} · {{ result.username }}@{{ host.address }}:{{ result.port }}</p>
      <strong v-if="result.portOnly">{{ result.pendingStep ? 'SSH 端口迁移未完成' : 'SSH 端口已更新' }}</strong>
      <template v-else>
        <strong>{{ result.username }} 账户已创建</strong>
        <span>{{ result.sudo ? (result.pendingStep === 'sudo' || result.pendingStep === 'keys' ? 'sudo：待配置' : 'sudo：已配置') : 'sudo 权限：未授予' }}</span>
        <span>SSH 公钥：{{ result.keyStatus === 'installed' ? '已登记 '+result.credentialIds.length+' 把' : result.keyStatus === 'retry' ? '登记失败' : '已跳过' }}</span>
      </template>
      <label v-if="retryPort" class="group row"><span>新 SSH 端口</span><Input v-model="proposedPort" label="新 SSH 端口" inputmode="numeric" autocomplete="off" :aria-invalid="!portValid" :disabled="busy || !canEdit"/></label>
      <p v-if="retryPort && !portValid" class="field-error" role="alert">请输入 20000–59999 的整数。</p>
      <span v-if="result.pendingStep" role="alert">{{ {keys:'公钥登记未完成',sudo:'sudo 配置未完成',port:'新 SSH 监听尚未就绪',verify:'SSH 登录入口待验证',savePort:'新端口已验证，主机库端口尚未更新，请保留当前会话重试',finish:'新端口已验证，旧端口迁移待完成',root:'未确认 root 密码更新结果',save:'服务器 root 密码已更新，本地保存失败。请保留本会话，解锁后重试保存。'}[result.pendingStep] }} {{ result.detail }}</span>
      <Button v-if="result.pendingStep" :disabled="!canSubmit || (retryPort && !portValid)" @click="submit">{{ busy ? '正在重试…' : '重试未完成步骤' }}</Button>
      <Button v-else-if="result.portOnly" variant="primary" @click="back">完成</Button>
      <Button v-else variant="primary" @click="openCreatedAccount">以 {{ result.username }} 打开新会话</Button>
    </div>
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
.account-modes { display:flex; background:var(--muted); border-radius:8px; padding:3px; }
.account-modes button { flex:1; padding:5px 0; border:none; background:none; font:inherit; color:var(--muted-foreground); cursor:pointer; border-radius:6px; }
.account-modes button[aria-pressed=true] { background:var(--surface); color:var(--foreground); box-shadow:0 1px 3px #0002; }
.restore { color:var(--primary); background:none; border:0; padding:0; font:inherit; cursor:pointer; overflow-wrap:anywhere; }
.restore:hover { text-decoration:underline; }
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
