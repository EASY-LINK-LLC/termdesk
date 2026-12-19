<script setup lang="ts">
import type { GroupRow } from '../../../shared/hostGroups'
import { computed, nextTick, onBeforeUnmount, reactive, ref, useId, watch } from 'vue'
import { securityState } from '../security'
import { CornerDownLeft, ChevronDown, Eye, EyeOff, Folder, IdCard, Keyboard, KeyRound, PanelRightClose, Plug, Search, Server, Terminal, UserRound } from '@lucide/vue'
import type { Host } from '../../../shared/model'
import { yubikeyInsertPrompt, yubikeyTouchPrompt, type SessionState } from '../../../shared/ssh'
import { savedAuthLabel, credentialOption, isFidoReference, type CredentialMeta } from '../../../shared/vault'
import { rdpConnectionHost, type ConnectionSetupRequest } from '../connectionSetup'
import { notify } from '../tips'
import Button from './ui/Button.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import DropdownMenu from './ui/DropdownMenu.vue'
import Input from './ui/Input.vue'
import HostAlternateKeys from './HostAlternateKeys.vue'
import Select from './ui/Select.vue'
import SearchableSelect from './ui/SearchableSelect.vue'

const props = withDefaults(defineProps<{
  host: Host
  state: SessionState
  busy: boolean
  logs: string[]
  message?: string
  credentials: CredentialMeta[]
  needsFidoPin?:boolean
  credentialsLoading?: boolean
  secure: boolean
  canSave: boolean
  initialCredentialId?: string
  jump?: boolean
  sftpOnly?: boolean
  groups?: GroupRow[]
}>(), { message: '', credentialsLoading: false, initialCredentialId: '', sftpOnly: false, groups: () => [] })
const emit = defineEmits<{ pin:[value:string]; connect: [request: ConnectionSetupRequest]; close: []; protocol:[host:Host]; restart: []; 'retry-credentials': [] }>()
const copyHost = (host: Host): Host => ({ ...host, tags: [...host.tags] })
const draft = reactive(copyHost(props.host))
const selectedProtocol=ref<'ssh'|'rdp'>('ssh'),rdpPort=ref(3389),rdpDomain=ref('')
const rdpPortId=`connection-rdp-port-${useId()}`
const step = ref<'protocol' | 'identity' | 'secret'>(props.jump?'identity':'protocol')
const selectedId = defineModel<string>('credentialId', { required: true })
const identityQuery = ref(''), password = ref(''), passphrase = ref(''), keyName = ref('')
const fidoPin=ref(''),pinField=ref<HTMLInputElement>()
watch(()=>props.needsFidoPin,async value=>{fidoPin.value='';if(value){await nextTick();pinField.value?.focus()}})
function sendPin(){if(fidoPin.value){emit('pin',fidoPin.value);fidoPin.value=''}}
const reveal = ref(false), showLogs = ref(false), drawerOpen = ref(false), choosingKey = ref(false)
const saveChoice = ref<boolean>()
const editHost = reactive(copyHost(props.host)), editTags = ref(props.host.tags.join(', ')), editCredentialId = ref('')
const editAlternates=ref<string[]>([]), expectedKeys=ref<string[]>([])
const editorFormId = `setup-edit-host-${useId()}`
const usernameId = `connection-username-${useId()}`
const portId = `connection-port-${useId()}`
const logsId = `connection-setup-log-${useId()}`
const usernameField = ref<HTMLInputElement>(), secretField = ref<HTMLInputElement>(), drawerField = ref<HTMLInputElement>()
const keyToken = ref('')
let disposed = false, keyRevision = 0
const waitingForYubiKey = computed(() => props.message === yubikeyInsertPrompt || props.message === yubikeyTouchPrompt)
const connecting = computed(() => props.busy || ['connecting', 'verifying', 'authenticating'].includes(props.state))
const failed = computed(() => props.state === 'error' && !connecting.value)
const failureSummary = computed(() => {
  const reason = props.message || props.logs.at(-1) || ''
  if (reason.startsWith('连接被拒绝') || /\bECONNREFUSED\b/.test(reason))
    return {title:'SSH 连接被拒绝', hint:'检查主机地址、SSH 端口和服务状态。'}
  if (reason.startsWith('连接超时')) return {title:'SSH 连接超时', hint:'检查网络连接和防火墙。'}
  if (reason.startsWith('无法解析主机地址')) return {title:'无法解析主机地址', hint:'检查主机名与 DNS 设置。'}
  if (reason.startsWith('服务器未接受 YubiKey 公钥')) return {title:'服务器未接受 YubiKey 公钥', hint:'检查登录账号和服务器已授权的公钥。'}
  if (reason.startsWith('SSH 服务未确认 YubiKey 公钥')) return {title:'YubiKey 公钥未确认', hint:'核对目标账号和已授权的公钥。'}
  if (reason.startsWith('YubiKey 已签名')) return {title:'YubiKey 已签名，登录未通过', hint:'检查服务器的认证策略。'}
  if (reason.startsWith('当前 SSH 登录步骤不支持公钥认证')) return {title:'当前登录步骤不支持公钥认证', hint:'核对目标账号和登录策略。'}
  if (reason.startsWith('SSH 服务器要求额外认证')) return {title:'SSH 还需要额外认证', hint:'当前登录尚未完成。'}
  if (reason.startsWith('SSH 算法协商失败')) return {title:'SSH 算法协商失败', hint:'核对客户端和服务器支持的算法。'}
  if (reason.startsWith('SSH 连接已中断')) return {title:'SSH 连接已中断', hint:'检查服务器状态。'}
  if (reason.startsWith('SSH 认证超时')) return {title:'SSH 认证超时', hint:'检查服务器响应和授权状态。'}
  if (reason.startsWith('无法到达 SSH 服务器')) return {title:'无法到达 SSH 服务器', hint:'检查网络和路由。'}
  if (reason.startsWith('等待 YubiKey 确认超时') || reason.startsWith('等待服务器身份确认超时')) return {title:reason, hint:''}
  if (reason.startsWith('认证失败')) return {title:'SSH 认证失败', hint:'检查用户名和所选登录凭据。'}
  if (reason === '已取消服务器身份确认') return {title:reason, hint:''}
  return {title:'SSH 连接失败', hint:''}
})
const canRemember = computed(() => props.canSave && props.secure)
const defaultSave = computed(() => canRemember.value && saveChoice.value !== false)
const selectedCredential = computed(() => props.credentials.find(item => item.id === selectedId.value))
const credentialUsable = (item: CredentialMeta, host: Host = draft) => isFidoReference(item.id) || Boolean(item.username?.trim()) || item.id === props.initialCredentialId && host.id === props.host.id && host.address === props.host.address && Number(host.port) === props.host.port && host.username === props.host.username && host.auth === props.host.auth && item.kind === host.auth
const identities = computed(() => props.credentials.filter(item => credentialOption(item).description.toLowerCase().includes(identityQuery.value.trim().toLowerCase())))
const credentialOptions = computed(() => [
  { value: '', label: '连接时输入' },
  ...props.credentials.map(item => ({ ...credentialOption(item), disabled: !credentialUsable(item, editHost) }))
])
const authOptions = [{ value: 'password', label: '密码' }, { value: 'key', label: 'SSH 密钥' }]
const groupOptions = computed(() => [{ value: '', label: '未分组' }, ...props.groups.map(row => ({ value: row.id, label: row.path }))])
const hasIdentity = computed(() => Boolean(draft.username.trim()) && (!selectedId.value || Boolean(selectedCredential.value && credentialUsable(selectedCredential.value))))
const portValid = computed(() => Number.isInteger(Number(selectedProtocol.value==='rdp'?rdpPort.value:draft.port)) && Number(selectedProtocol.value==='rdp'?rdpPort.value:draft.port) >= 1 && Number(selectedProtocol.value==='rdp'?rdpPort.value:draft.port) <= 65535)
const secretReady = computed(() => draft.auth === 'password' || Boolean(keyToken.value))
const primaryLabel = computed(() => defaultSave.value ? '继续并保存' : step.value === 'identity' && !selectedId.value ? '继续' : '连接')
const connectionLabel = computed(() => `${props.sftpOnly ? 'SFTP' : 'SSH'} ${draft.address}:${draft.port}`)
const routeDescription = computed(() => failed.value ? '连接失败' : connecting.value ? props.message || '正在连接' : step.value === 'protocol' ? '选择连接协议' : step.value === 'identity' ? '选择账号与凭据' : '输入认证信息')
const authNodes = computed(() => Math.min(3, Math.max(1, props.logs.filter(line => /认证|authenticat/i.test(line)).length)))
const routeKeyboards = computed(() => failed.value ? authNodes.value : step.value === 'secret' || connecting.value ? 1 : 0)
const splitActions = computed(() => [
  { id: 'save', label: '继续并保存', disabled: !canRemember.value, reason: props.canSave ? '本地安全存储不可用' : '当前窗口不能保存主机' },
  { id: 'once', label: '仅连接，不保存' }
])

function clearSecrets() { fidoPin.value='';keyRevision++; choosingKey.value = false; password.value = ''; passphrase.value = ''; keyToken.value = ''; keyName.value = ''; reveal.value = false }
function focusIdentity() { void nextTick(() => usernameField.value?.focus()) }
function advanceProtocol() {
  if (connecting.value || !portValid.value) return
  if(selectedProtocol.value==='rdp'&&!props.sftpOnly){clearSecrets();emit('protocol',rdpConnectionHost(draft,Number(rdpPort.value),rdpDomain.value));return}
  draft.port = Number(draft.port); step.value = 'identity'; focusIdentity()
}
function chooseIdentity(item: CredentialMeta) {
  if (connecting.value || !credentialUsable(item)) return
  selectedId.value = item.id
  draft.username = item.username?.trim() || props.host.username
  draft.auth = item.kind
  clearSecrets()
}
function changeUsername() { if (!isFidoReference(selectedId.value)) selectedId.value = ''; clearSecrets() }
function submit(save = defaultSave.value) {
  if (connecting.value || !hasIdentity.value || !portValid.value || save && !canRemember.value) return
  if (step.value === 'identity' && !selectedId.value) { saveChoice.value = save; step.value = 'secret'; void nextTick(() => secretField.value?.focus()); return }
  if (!selectedId.value && !secretReady.value) { notify('请选择私钥文件', 'error'); return }
  const host = copyHost({ ...draft, name: draft.name.trim() || draft.address.trim(), address: draft.address.trim(), username: draft.username.trim(), port: Number(draft.port) })
  const request: ConnectionSetupRequest = { host, save, ...(selectedId.value ? { credentialId: selectedId.value } : draft.auth === 'password' ? { password: password.value } : { keyToken: keyToken.value, passphrase: passphrase.value }) }
  emit('connect', request)
  clearSecrets()
}
function submitAction(id: string) { if (id === 'save' || id === 'once') submit(id === 'save') }
function enter(event: KeyboardEvent, action: () => void) { event.preventDefault(); if (event.isComposing || event.repeat || event.keyCode === 229) return; action() }
async function chooseKey() {
  if (connecting.value || choosingKey.value) return
  const revision = ++keyRevision; choosingKey.value = true
  try { const chosen = await window.termdesk?.ssh.chooseKey(); if (!disposed && revision === keyRevision && chosen) { keyToken.value = chosen.token; keyName.value = chosen.name } }
  catch { if (!disposed && revision === keyRevision) notify('无法读取私钥文件', 'error') }
  finally { if (!disposed && revision === keyRevision) choosingKey.value = false }
}
function restart() {
  if (connecting.value) return
  clearSecrets(); saveChoice.value = undefined; step.value = props.jump?'identity':'protocol'; showLogs.value = false; drawerOpen.value = false
  emit('restart')
}
function edit() {
  Object.assign(editHost, copyHost(draft)); editTags.value = draft.tags.join(', '); editCredentialId.value = selectedId.value
  const bound=props.credentials.find(item=>item.id===props.initialCredentialId)
  expectedKeys.value=bound?[bound.id,...bound.alternates??[]]:[]
  editAlternates.value=editCredentialId.value===bound?.id?[...bound.alternates??[]]:[]
  drawerOpen.value = true; void nextTick(() => drawerField.value?.focus())
}
function editCredential(value: string) {
  const item = props.credentials.find(item => item.id === value)
  if (value && (!item || !credentialUsable(item, editHost))) return
  if(value!==editCredentialId.value)editAlternates.value=[...item?.alternates??[]]
  editCredentialId.value = value
  if (item) { editHost.username = item.username?.trim() || props.host.username; editHost.auth = item.kind }
}
function applyEdit() {
  if (connecting.value) return
  const port = Number(editHost.port)
  if (!editHost.address.trim() || !Number.isInteger(port) || port < 1 || port > 65535 || !editHost.username.trim()) { notify('请填写地址和用户名，端口范围为 1–65535', 'error'); return }
  const tags = editTags.value.split(/[,，]/).map(item => item.trim()).filter(Boolean)
  if (tags.length > 20 || tags.some(item => item.length > 64)) { notify('标签最多 20 个，每个最多 64 字', 'error'); return }
  const credentialId = editCredentialId.value
  if (credentialId && !props.credentials.some(item => item.id === credentialId && credentialUsable(item, editHost))) {
    notify('请选择可用的已保存凭据', 'error'); return
  }
  Object.assign(draft, copyHost({ ...editHost, address: editHost.address.trim(), name: editHost.name.trim() || editHost.address.trim(), username: editHost.username.trim(), port, tags }))
  selectedId.value = credentialId
  clearSecrets()
  drawerOpen.value = false
  showLogs.value = false
  if (credentialId) {
    const keys=isFidoReference(credentialId)&&canRemember.value
      ? {expected:[...expectedKeys.value],alternates:[...editAlternates.value]} : undefined
    emit('connect', { host: copyHost(draft), credentialId, keys, save: canRemember.value })
    return
  }
  saveChoice.value = canRemember.value
  step.value = 'secret'
  emit('restart')
  void nextTick(() => secretField.value?.focus())
}
async function copyLogs() {
  try { await navigator.clipboard.writeText(props.logs.join('\n') || props.message || '尚未开始连接'); if (!disposed) notify('连接日志已复制') }
  catch { if (!disposed) notify('复制失败，请检查剪贴板权限', 'error') }
}
watch(() => props.initialCredentialId, value => { if (props.state === 'idle' && !connecting.value && step.value === 'protocol') selectedId.value = value })
watch(() => props.host, host => { if (!connecting.value) Object.assign(draft, copyHost(host)) }, { deep: true })
watch(() => props.busy, value => { if (value) { keyRevision++; choosingKey.value = false; clearSecrets(); drawerOpen.value = false } })
watch(() => securityState.locked, value => { if (value) { clearSecrets(); drawerOpen.value = false } })
watch(failed, value => { if (value) showLogs.value = true })
onBeforeUnmount(() => { disposed = true; keyRevision++; clearSecrets() })
</script>

<template>
  <section class="connection-setup" :class="{ 'has-host-editor': drawerOpen }" aria-label="新建 SSH 连接">
    <main class="setup-main">
      <div class="setup-panel">
        <header class="setup-host">
          <span class="setup-host-icon" aria-hidden="true"><Server /></span>
          <div class="setup-host-identity"><h1 :title="draft.name || draft.address">{{ draft.name || draft.address }}</h1><p :title="connectionLabel">{{ step === 'protocol' && !connecting && !failed ? draft.address : connectionLabel }}</p></div>
          <Button v-if="!failed && (connecting || step === 'secret')" class="setup-secondary setup-logs-toggle" :aria-expanded="showLogs" :aria-controls="logsId" @click="showLogs = !showLogs">{{ showLogs ? '收起日志' : '查看日志' }}</Button>
        </header>

        <div class="setup-route" :class="{ failed, working: connecting, 'with-auth': routeKeyboards > 0 }" :style="{ '--setup-progress': failed ? '100%' : routeKeyboards ? '50%' : '0%' }" role="img" :aria-label="routeDescription">
          <div class="setup-route-line"><i /></div>
          <span class="setup-route-node setup-source"><UserRound v-if="step === 'identity' && !connecting && !failed"/><Plug v-else/></span>
          <span v-for="node in routeKeyboards" :key="node" class="setup-route-node setup-auth-node" :class="{ spinning: connecting && node === routeKeyboards }" :style="{ left: `${node / (routeKeyboards + 1) * 100}%` }"><Keyboard /></span>
          <span class="setup-route-node setup-destination"><Terminal /></span>
        </div>

        <template v-if="failed">
          <h2 class="setup-error-heading" role="alert">{{ failureSummary.title }}</h2>
          <p v-if="failureSummary.hint" class="setup-error-hint">{{ failureSummary.hint }}</p>
          <div class="setup-log-heading"><span>连接日志</span><Button class="setup-secondary" size="sm" @click="copyLogs">复制日志</Button></div>
          <div :id="logsId" class="setup-log-card setup-failed-logs" role="region" aria-label="连接日志"><p v-for="(line, index) in logs" :key="index">{{ line }}</p><p v-if="!logs.length">{{ message || '连接未能完成，请检查主机和认证信息。' }}</p></div>
          <footer class="setup-footer setup-error-actions"><Button variant="ghost" class="setup-secondary" @click="emit('close')">关闭</Button><Button variant="ghost" class="setup-secondary" @click="edit">编辑主机</Button><Button variant="primary" class="setup-primary setup-end" @click="restart">重新开始</Button></footer>
        </template>

        <form v-else-if="connecting && needsFidoPin" class="setup-secret-form" @submit.prevent="sendPin">
          <label>YubiKey FIDO2 PIN<input ref="pinField" v-model="fidoPin" class="input" type="password" autocomplete="off" maxlength="63" required autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
          <footer class="setup-footer"><Button type="button" variant="ghost" @click="emit('close')">取消</Button><Button type="submit" variant="primary" :disabled="!fidoPin">继续</Button></footer>
        </form>
        <template v-else-if="connecting">
          <p class="setup-live-status" :class="{ 'setup-key-prompt': waitingForYubiKey }" role="status">{{ message || '正在建立连接…' }}</p>
          <div v-if="showLogs" :id="logsId" class="setup-log-card" role="region" aria-label="连接日志"><p v-for="(line, index) in logs" :key="index">{{ line }}</p><p v-if="!logs.length">正在启动连接…</p></div>
          <footer class="setup-footer"><Button variant="ghost" class="setup-secondary" @click="emit('close')">关闭</Button></footer>
        </template>

        <form v-else-if="step === 'protocol'" class="setup-protocol-form" @submit.prevent="advanceProtocol">
          <h2>选择协议</h2>
          <div class="setup-protocol-card" :class="{selected:selectedProtocol==='ssh'}">
            <button type="button" class="setup-protocol-choice" :aria-pressed="selectedProtocol==='ssh'" aria-label="选择 SSH 协议" @click="selectedProtocol='ssh'"><strong>SSH</strong><p :title="`ssh ${draft.address}`">ssh {{ draft.address }}</p></button>
            <label :for="portId">端口：<input :id="portId" v-model.number="draft.port" type="number" min="1" max="65535" aria-label="SSH 端口" :disabled="selectedProtocol!=='ssh'" :required="selectedProtocol==='ssh'" @focus="selectedProtocol='ssh'" @keydown.enter="enter($event, advanceProtocol)" autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
          </div>
          <div v-if="!sftpOnly" class="setup-protocol-card" :class="{selected:selectedProtocol==='rdp'}">
            <button type="button" class="setup-protocol-choice" :aria-pressed="selectedProtocol==='rdp'" aria-label="选择 RDP 协议" @click="selectedProtocol='rdp'"><strong>RDP</strong><p :title="`rdp ${draft.address}`">rdp {{draft.address}}</p></button>
            <label :for="rdpPortId">端口：<input :id="rdpPortId" v-model.number="rdpPort" type="number" min="1" max="65535" :disabled="selectedProtocol!=='rdp'" :required="selectedProtocol==='rdp'" aria-label="RDP 端口" @focus="selectedProtocol='rdp'" @keydown.enter="enter($event,advanceProtocol)" autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
          </div>
          <label v-if="selectedProtocol==='rdp'&&!sftpOnly" class="setup-protocol-domain">域（可选）<Input v-model="rdpDomain" label="RDP 域" maxlength="256" autocomplete="off"/></label>
          <footer class="setup-footer setup-protocol-actions"><Button variant="ghost" class="setup-secondary" @click="emit('close')">关闭</Button><Button variant="primary" class="setup-primary setup-end" type="submit" :disabled="!portValid">继续</Button></footer>
        </form>

        <form v-else-if="step === 'identity'" class="setup-identity-form" @submit.prevent="submit()">
          <label class="setup-floating-field" :for="usernameId"><span>用户名</span><input :id="usernameId" ref="usernameField" v-model="draft.username" autocomplete="username" required maxlength="256" @input="changeUsername" @keydown.enter="enter($event, () => submit())" autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
          <label v-if="jump && !selectedId">认证方式<Select v-model="draft.auth" label="认证方式" :options="authOptions"/></label>
          <div class="setup-identity-search"><Search aria-hidden="true"/><input v-model="identityQuery" aria-label="搜索已保存凭据" placeholder="搜索已保存凭据" maxlength="256" autocorrect="off" autocapitalize="off" spellcheck="false"/><Keyboard aria-hidden="true"/></div>
          <div class="setup-identities" aria-label="已保存凭据">
            <button v-for="item in identities" :key="item.id" type="button" class="setup-identity-card" :class="{ selected: selectedId === item.id }" :disabled="!credentialUsable(item)" :aria-pressed="selectedId === item.id" :title="credentialUsable(item) ? item.name || item.username : '请先在密钥管理补充账号'" @click="chooseIdentity(item)">
              <span class="setup-identity-icon" aria-hidden="true"><IdCard/></span><span class="setup-identity-text"><strong>{{ item.name || item.username || '未命名凭据' }}</strong><small>{{ isFidoReference(item.id) ? 'YubiKey FIDO2' : item.kind === 'key' ? 'SSH 密钥' : '密码' }}{{ !credentialUsable(item) ? ' · 缺少账号' : '' }}</small></span>
            </button>
            <p v-if="credentialsLoading" class="setup-hint" role="status">正在读取已保存凭据…</p>
            <p v-else-if="!identities.length&&identityQuery" class="setup-hint">没有匹配的凭据</p>
            <Button v-if="!credentialsLoading" variant="ghost" class="setup-retry-credentials" @click="emit('retry-credentials')">刷新凭据</Button>
          </div>
          <footer class="setup-footer"><Button variant="ghost" class="setup-secondary" @click="emit('close')">关闭</Button><Button variant="ghost" v-if="!jump" class="setup-secondary setup-edit-action" @click="edit">编辑</Button><div class="setup-split-button"><Button variant="primary" class="setup-primary" type="submit" :disabled="!hasIdentity || credentialsLoading">{{ primaryLabel }}</Button><DropdownMenu :items="splitActions" @select="submitAction"><Button variant="primary" class="setup-primary setup-menu-button" aria-label="选择连接和保存方式" :disabled="!hasIdentity || credentialsLoading"><ChevronDown/></Button></DropdownMenu></div></footer>
        </form>

        <form v-else class="setup-secret-form" @submit.prevent="submit()">
          <div v-if="draft.auth === 'password'" class="setup-secret-field"><input ref="secretField" v-model="password" :type="reveal ? 'text' : 'password'" aria-label="SSH 密码" placeholder="密码" autocomplete="off" maxlength="8192" @keydown.enter="enter($event, () => submit())" autocorrect="off" autocapitalize="off" spellcheck="false"/><PasswordVisibilityButton :aria-label="reveal ? '隐藏密码' : '显示密码'" :aria-pressed="reveal" @click="reveal = !reveal"><Eye v-if="reveal"/><EyeOff v-else/></PasswordVisibilityButton></div>
          <template v-else><Button class="setup-key-file setup-secondary" :disabled="choosingKey" @click="chooseKey"><KeyRound/>{{ choosingKey ? '正在选择…' : keyName || '选择私钥文件' }}</Button><div class="setup-secret-field"><input ref="secretField" v-model="passphrase" :type="reveal ? 'text' : 'password'" aria-label="私钥口令" placeholder="私钥口令（未加密可留空）" autocomplete="off" maxlength="8192" @keydown.enter="enter($event, () => submit())" autocorrect="off" autocapitalize="off" spellcheck="false"/><PasswordVisibilityButton :aria-label="reveal ? '隐藏口令' : '显示口令'" :aria-pressed="reveal" @click="reveal = !reveal"><Eye v-if="reveal"/><EyeOff v-else/></PasswordVisibilityButton></div></template>
          <p v-if="!secure" class="setup-hint">本地安全存储不可用，仅用于本次连接</p>
          <footer class="setup-footer"><Button variant="ghost" class="setup-secondary" @click="emit('close')">关闭</Button><div class="setup-split-button setup-end"><Button variant="primary" class="setup-primary" type="submit" :disabled="!secretReady || choosingKey">{{ primaryLabel }}</Button><DropdownMenu :items="splitActions" @select="submitAction"><Button variant="primary" class="setup-primary setup-menu-button" aria-label="选择连接和保存方式" :disabled="!secretReady || choosingKey"><ChevronDown/></Button></DropdownMenu></div></footer>
          <div v-if="showLogs" :id="logsId" class="setup-log-card" role="region" aria-label="连接日志"><p v-for="(line, index) in logs" :key="index">{{ line }}</p><p v-if="!logs.length">尚未开始连接</p></div>
        </form>
      </div>
    </main>

    <aside v-if="drawerOpen" class="setup-host-editor" aria-label="编辑主机" @keydown.esc.stop="drawerOpen = false">
      <header>
        <span class="setup-host-icon" aria-hidden="true"><Server/></span>
        <h2>编辑主机</h2>
        <Button variant="ghost" size="icon-sm" aria-label="收起侧栏" @click="drawerOpen = false"><PanelRightClose/></Button>
      </header>
      <form :id="editorFormId" class="setup-editor-fields" @submit.prevent="applyEdit">
        <section>
          <h3>连接</h3>
          <div class="editor-endpoint">
            <label>主机地址<input ref="drawerField" v-model="editHost.address" class="input" required maxlength="256" spellcheck="false" autocorrect="off" autocapitalize="off"/></label>
            <label>SSH 端口<input v-model.number="editHost.port" class="input" type="number" min="1" max="65535" required autocorrect="off" autocapitalize="off" spellcheck="false"/></label>
          </div>
        </section>
        <section>
          <h3>身份验证</h3>
          <div class="editor-row"><label :for="editorFormId+'-credential'">登录凭据</label><SearchableSelect :id="editorFormId+'-credential'" :model-value="editCredentialId" :options="credentialOptions" label="已保存凭据" @update:model-value="editCredential"/></div>
          <dl v-if="editCredentialId" class="editor-summary">
            <div><dt>用户名</dt><dd>{{editHost.username}}</dd></div>
            <div><dt>认证方式</dt><dd>{{savedAuthLabel(editCredentialId,editHost.auth)}}</dd></div>
          </dl>
          <template v-else>
            <label class="editor-row">用户名<Input v-model="editHost.username" label="用户名" required maxlength="256"/></label>
            <label class="editor-row">认证方式<Select :model-value="editHost.auth" :options="authOptions" label="认证方式" @update:model-value="value => { if (value === 'key' || value === 'password') editHost.auth = value }" /></label>
          </template>
          <HostAlternateKeys v-if="canRemember" v-model="editAlternates" class="editor-alternates" :primary="editCredentialId" :items="credentials"/>
        </section>
        <section>
          <h3>通用</h3>
          <label class="editor-row">名称<Input v-model="editHost.name" label="主机名称" placeholder="名称" maxlength="256"/></label>
          <div class="editor-row"><label :for="editorFormId+'-group'">分组</label><div class="editor-group"><Folder aria-hidden="true"/><Select :id="editorFormId+'-group'" v-model="editHost.group" :options="groupOptions" label="分组"/></div></div>
          <label class="editor-row">标签<Input v-model="editTags" label="标签" placeholder="标签（逗号分隔）"/></label>
        </section>
      </form>
      <footer>
        <Button variant="primary" class="setup-primary" type="submit" :form="editorFormId" :disabled="connecting">
          {{ editCredentialId ? (canRemember ? '保存并连接' : '仅连接') : (editHost.auth === 'password' ? '继续输入密码' : '继续选择私钥') }}<CornerDownLeft aria-hidden="true"/>
        </Button>
      </footer>
    </aside>
  </section>
</template>

<style scoped>
.connection-setup{--setup-blue:var(--connection-accent,#248ff3);--setup-blue-foreground:var(--connection-accent-foreground,#fff);display:flex;flex:1;width:100%;min-width:0;min-height:0;overflow:hidden;background:var(--background);color:var(--foreground)}
.setup-main{flex:1;min-width:0;min-height:0;overflow:auto;overscroll-behavior:contain;padding:94px 24px 56px}
.setup-panel{width:min(100%,396px);margin:0 auto}
.setup-host{display:flex;align-items:center;gap:16px;padding:0 8px;min-height:40px}
.setup-host-icon,.setup-identity-icon{display:grid;place-items:center;flex-shrink:0;width:40px;height:40px;border-radius:12px;background:var(--connection-icon-background,#004d75);color:var(--setup-blue-foreground)}
.setup-host-icon>svg{width:25px;height:25px;stroke-width:2.5}
.setup-host-identity{flex:1;min-width:0}.setup-host-identity h1{font-size:14px;line-height:20px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.setup-host-identity p{margin-top:3px;font-size:12px;line-height:18px;color:var(--muted-foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.connection-setup .setup-secondary,.connection-setup .setup-primary{height:36px;min-height:36px;border:0;border-radius:10px;padding:0 16px;font-size:14px;line-height:20px;font-weight:500;white-space:nowrap;box-shadow:none}
.connection-setup .setup-secondary{background:var(--muted);color:var(--foreground)}.connection-setup .setup-secondary:hover:not(:disabled){background:var(--menu-hover,var(--card))}
.connection-setup .setup-primary{background:var(--setup-blue);color:var(--setup-blue-foreground)}.connection-setup .setup-primary:hover:not(:disabled){background:color-mix(in srgb,var(--setup-blue) 90%,var(--foreground))}.connection-setup .setup-primary:disabled{background:var(--muted);color:var(--muted-foreground);opacity:.65}
.setup-host .setup-logs-toggle{flex-shrink:0;margin-left:auto}
.setup-route{position:relative;display:flex;align-items:center;justify-content:space-between;height:24px;margin:26px 8px 0}
.setup-route-line{position:absolute;left:12px;right:12px;height:4px;background:color-mix(in srgb,var(--muted-foreground) 60%,var(--background));border-radius:2px;overflow:hidden}.setup-route-line i{display:block;width:var(--setup-progress);height:100%;background:var(--setup-blue)}
.setup-route-node{position:relative;z-index:1;display:grid;place-items:center;width:24px;height:24px;flex-shrink:0;border-radius:50%;background:var(--setup-blue);color:var(--setup-blue-foreground)}.setup-route-node>svg{width:15px;height:15px;stroke-width:2.5}.setup-destination{background:color-mix(in srgb,var(--muted-foreground) 65%,var(--background));color:var(--setup-blue-foreground)}.setup-auth-node{position:absolute;transform:translateX(-50%)}.setup-auth-node>svg{width:16px;height:16px}.setup-route.failed .setup-route-node,.setup-route.failed .setup-route-line i{background:var(--destructive);color:var(--setup-blue-foreground)}.setup-route-node.spinning::after{content:'';position:absolute;inset:-5px;border:2px solid transparent;border-top-color:var(--setup-blue);border-right-color:var(--setup-blue);border-radius:50%;animation:setup-spin 1s linear infinite}
.setup-protocol-form{margin-top:32px}.setup-protocol-form h2{font-size:18px;font-weight:400;line-height:26px;margin-bottom:30px}.setup-protocol-card{display:flex;align-items:flex-end;justify-content:space-between;gap:16px;min-height:64px;padding:10px 16px;border:2px solid transparent;border-radius:14px;background:var(--card)}.setup-protocol-card.selected{border-color:var(--success)}.setup-protocol-card+.setup-protocol-card{margin-top:12px}.setup-protocol-choice{display:block;min-width:0;flex:1;text-align:left;padding:0;align-self:stretch}.setup-protocol-choice:focus-visible{outline:2px solid var(--ring);outline-offset:4px}.setup-protocol-card>div{min-width:0;flex:1}.setup-protocol-card strong{font-size:14px;font-weight:500;line-height:20px}.setup-protocol-card p{font-size:13px;font-style:italic;line-height:19px;margin-top:3px;color:var(--muted-foreground);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.setup-protocol-card label{display:flex;align-items:center;font-size:13px;color:var(--muted-foreground);white-space:nowrap}.setup-protocol-card input{width:44px;min-width:0;background:transparent;border:0;border-bottom:1px solid var(--muted-foreground);color:inherit;font:inherit;padding:0 0 1px;outline:none;border-radius:0;-moz-appearance:textfield}.setup-protocol-card input::-webkit-inner-spin-button{appearance:none}.setup-protocol-card input:focus{border-color:var(--setup-blue);color:var(--foreground)}
.setup-protocol-domain{display:flex;flex-direction:column;gap:8px;margin-top:16px;font-size:12px;color:var(--muted-foreground)}
.setup-footer{display:flex;align-items:center;gap:10px;margin-top:46px}.setup-end{margin-left:auto}.setup-protocol-actions{margin-top:64px}.setup-edit-action{margin-left:auto}.setup-split-button{display:flex;gap:2px;min-width:0}.setup-split-button>.setup-primary{border-radius:10px 2px 2px 10px}.setup-split-button .setup-menu-button{width:36px;padding:0;border-radius:2px 10px 10px 2px;flex-shrink:0}.setup-menu-button>svg{width:18px;height:18px}
.setup-identity-form{margin-top:30px}.setup-floating-field{position:relative;display:block;border:1px solid var(--border);border-radius:10px;min-height:36px}.setup-floating-field:focus-within{border-color:var(--setup-blue)}.setup-floating-field>span{position:absolute;top:-9px;left:6px;padding:0 4px;background:var(--background);font-size:11px;line-height:16px;color:var(--muted-foreground)}.setup-floating-field:focus-within>span{color:var(--setup-blue)}.setup-floating-field>input{width:100%;height:34px;padding:6px 10px;background:transparent;border:0;border-radius:10px;color:var(--foreground);font:inherit;font-size:14px;outline:none;box-shadow:none}
.setup-identity-search{display:flex;align-items:center;gap:10px;height:36px;margin-top:12px;color:var(--muted-foreground)}.setup-identity-search>svg{width:16px;height:16px;flex-shrink:0;color:var(--foreground)}.setup-identity-search>svg:last-child{margin-left:auto;width:14px;height:14px}.setup-identity-search>input{min-width:0;flex:1;border:0;outline:none;padding:0;background:transparent;color:var(--foreground);font:inherit;font-size:12px}.setup-identity-search>input::placeholder{color:var(--muted-foreground)}
.setup-identities{display:flex;flex-direction:column;gap:14px;margin-top:10px;max-height:min(46vh,420px);overflow:auto;overscroll-behavior:contain;scroll-padding:4px}.setup-identity-card{display:flex;align-items:center;gap:10px;width:100%;min-height:64px;padding:10px 12px;border:1px solid transparent;border-radius:14px;background:var(--card);color:var(--foreground);text-align:left;cursor:pointer}.setup-identity-card:hover:not(:disabled){background:var(--menu-hover,var(--muted))}.setup-identity-card.selected{border-color:var(--setup-blue);background:var(--muted)}.setup-identity-card:disabled{opacity:.5;cursor:not-allowed}.setup-identity-icon{border-radius:12px}.setup-identity-icon>svg{width:24px;height:24px;stroke-width:2.5}.setup-identity-text{display:flex;flex:1;min-width:0;flex-direction:column;gap:2px}.setup-identity-text strong{font-size:14px;font-weight:500;line-height:20px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.setup-identity-text small{font-size:12px;line-height:18px;color:var(--muted-foreground)}.setup-hint{font-size:12px;line-height:18px;color:var(--muted-foreground);margin:8px 0}.setup-retry-credentials{align-self:flex-start;color:var(--muted-foreground);font-size:12px;min-height:30px;height:30px;padding:0 4px}.setup-identity-form>.setup-footer{margin-top:46px}
.setup-secret-form{margin-top:42px}.setup-auth-kind{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:12px;font-size:12px;color:var(--muted-foreground)}.setup-auth-kind>.input{width:128px;height:30px;min-height:30px;font-size:12px;background:var(--card);border-color:transparent}.setup-secret-field{display:flex;align-items:center;min-width:0;border:1px solid var(--border);border-radius:10px;height:36px;overflow:hidden}.setup-secret-field:focus-within{border-color:var(--setup-blue)}.setup-secret-field>input{flex:1;min-width:0;width:100%;height:34px;border:0;outline:none;padding:6px 10px;background:transparent;color:var(--foreground);font:inherit;font-size:14px;border-radius:10px;box-shadow:none}.setup-secret-field>input::placeholder{color:var(--muted-foreground)}.setup-secret-field>.button{flex-shrink:0;width:36px;min-height:34px;height:34px;background:transparent;color:var(--muted-foreground);border:0}.setup-secret-field>.button>svg{width:16px;height:16px}.setup-key-file{width:100%;justify-content:flex-start;margin-bottom:12px;overflow:hidden;text-overflow:ellipsis}.setup-key-file>svg{width:16px;height:16px;flex-shrink:0}.setup-secret-form>.setup-footer{margin-top:30px}
.setup-log-card{max-height:min(40vh,300px);overflow:auto;overscroll-behavior:contain;margin-top:24px;padding:20px 28px;border-radius:16px;background:var(--card);font-size:14px;line-height:1.6;color:var(--foreground);white-space:pre-wrap;overflow-wrap:anywhere;user-select:text}.setup-log-card p+p{margin-top:10px}.setup-error-heading{margin-top:32px;color:var(--destructive);font-size:16px;font-weight:600;line-height:24px;text-align:start}.setup-error-hint,.setup-log-heading{color:var(--muted-foreground);font-size:13px}.setup-error-hint{margin-top:4px}.setup-log-heading{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:16px 0 6px}.setup-log-heading .button{min-height:28px;height:28px}.setup-failed-logs{max-height:min(42vh,330px);margin-top:0}.setup-error-actions{margin-top:44px}.setup-live-status{margin-top:30px;font-size:13px;line-height:20px;color:var(--muted-foreground)}
.connection-setup.has-host-editor { container-type: inline-size; }
.setup-host-editor {
  --editor-line: color-mix(in srgb, var(--border) 86%, var(--foreground));
  --editor-label: color-mix(in srgb, var(--muted-foreground) 75%, var(--foreground));
  display: flex;
  flex-direction: column;
  flex: none;
  align-self: flex-start;
  width: 364px;
  max-width: calc(100% - 24px);
  max-height: calc(100% - 18px);
  margin: 9px 12px;
  overflow: hidden;
  border: 1px solid var(--editor-line);
  border-radius: 14px;
  background: linear-gradient(120deg, var(--card), color-mix(in srgb, var(--card) 70%, var(--surface)));
  box-shadow: 0 12px 32px rgb(7 10 22 / 18%);
}
.setup-host-editor > header {
  display: flex;
  flex: none;
  align-items: center;
  gap: 10px;
  height: 55px;
  padding-inline: 17px;
  border-bottom: 1px solid var(--editor-line);
}
.setup-host-editor header .setup-host-icon { width: 29px; height: 29px; border-radius: 8px; }
.setup-host-editor header .setup-host-icon svg { width: 17px; height: 17px; stroke-width: 1.75; }
.setup-host-editor h2 { margin: 0; font-size: 16px; font-weight: 600; }
.setup-host-editor header .button { margin-inline-start: auto; }
.setup-editor-fields { min-height: 0; overflow: auto; overscroll-behavior: contain; padding-inline: 17px; }
.setup-editor-fields > section { padding: 14px 0 15px; }
.setup-editor-fields > section + section { border-top: 1px solid var(--editor-line); }
.setup-editor-fields h3 { margin: 0 0 9px; font-size: 13px; line-height: 18px; font-weight: 600; }
.setup-editor-fields label, .editor-summary { color: var(--editor-label); font-size: 12px; line-height: 16px; }
.setup-editor-fields :deep(.input) {
  width: 100%;
  min-width: 0;
  height: 33px;
  min-height: 33px;
  border: 1px solid var(--editor-line);
  border-radius: 7px;
  background-color: var(--muted);
  color: var(--foreground);
  font-size: 13px;
}
.setup-editor-fields :deep(.input:focus-visible) { border-color: var(--setup-blue); outline: 2px solid color-mix(in srgb, var(--setup-blue) 30%, transparent); outline-offset: 0; }
.editor-endpoint { display: grid; grid-template-columns: minmax(0, 1fr) min(117px, 40%); gap: 10px; }
.editor-endpoint label, .editor-alternates { display: grid; gap: 4px; min-width: 0; }
.editor-endpoint .input { font: 12.5px/18px ui-monospace, Menlo, Consolas, monospace; padding-inline: 10px; }
.editor-row { display: grid; grid-template-columns: 73px minmax(0, 1fr); gap: 8px; align-items: center; }
.editor-row + .editor-row { margin-top: 6px; }
.editor-summary { display: flex; flex-wrap: wrap; gap: 4px 9px; margin: 9px 0 0 81px; }
.editor-summary > div { display: flex; gap: 5px; min-width: 0; }
.editor-summary > div + div { padding-inline-start: 9px; border-inline-start: 1px solid var(--editor-line); }
.editor-summary dt { flex: none; }
.editor-summary dd { margin: 0; color: var(--foreground); overflow-wrap: anywhere; }
.editor-alternates { margin-top: 9px; }
.editor-group { position: relative; }
.editor-group > svg { position: absolute; left: 10px; top: 50%; transform: translateY(-50%); width: 14px; height: 14px; color: var(--editor-label); pointer-events: none; }
.editor-group :deep(.termdesk-select-trigger) { padding-inline-start: 32px; }
.setup-host-editor > footer { flex: none; display: flex; justify-content: flex-end; padding: 12px 17px; border-top: 1px solid var(--editor-line); background: color-mix(in srgb, var(--surface) 45%, transparent); }
.setup-host-editor > footer .setup-primary { height: 32px; min-height: 32px; border-radius: 7px; font-size: 13px; font-weight: 600; }
.setup-host-editor > footer svg { width: 14px; height: 14px; }
@container (max-width: 650px) {
  .has-host-editor .setup-main { display: none; }
  .setup-host-editor { margin-inline-start: auto; }
}
@keyframes setup-spin{to{transform:rotate(360deg)}}
@media(max-width:760px){.setup-main{padding:48px 20px 32px}.has-host-editor .setup-main{padding-inline:16px}.setup-host{gap:10px;padding-inline:0}.setup-host .setup-logs-toggle{padding-inline:10px;font-size:12px}.setup-error-actions{flex-wrap:wrap}.setup-error-actions .setup-end{margin-left:auto}}
@media(max-width:560px){.connection-setup.has-host-editor .setup-main{display:none}.setup-main{padding-top:40px}.setup-identity-form>.setup-footer{flex-wrap:wrap;justify-content:space-between}.setup-edit-action{margin-left:0}.setup-split-button{margin-left:auto}.setup-log-card{padding:16px}.setup-error-heading{font-size:15px}.setup-protocol-actions{margin-top:44px}}
@media(pointer:coarse){.connection-setup .setup-secondary,.connection-setup .setup-primary{min-height:44px;height:44px}.setup-split-button .setup-menu-button{width:44px}.setup-floating-field,.setup-secret-field{min-height:44px}.setup-floating-field>input,.setup-secret-field>input{height:42px;font-size:16px}.setup-identity-search{height:44px}.setup-identity-search>input{font-size:16px}.setup-identity-card{min-height:64px}.setup-auth-kind>.input{min-height:44px}.setup-secret-field>.button{height:42px;min-height:42px;width:44px}.setup-editor-fields :deep(.input),.setup-host-editor > footer .setup-primary{height:44px;min-height:44px}.setup-protocol-card input{min-height:32px;font-size:16px}}
@media(prefers-reduced-motion:reduce){.setup-route-node.spinning::after{animation:none}}
.setup-live-status.setup-key-prompt { color:var(--yubikey-prompt, var(--foreground)); }
</style>
