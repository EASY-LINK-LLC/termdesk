<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue'
import AccountAuthorizedKeys from './AccountAuthorizedKeys.vue'
import ToolHeader from './operations/ToolHeader.vue'
import { accountToolNames, type LoginTool } from './operations/accountToolNames'
import { ArrowRight, Copy, Eye, EyeOff } from '@lucide/vue'
import type { Host } from '../../../shared/model'
import { ALREADY_INITIALIZED, ROOT_SESSION_REQUIRED, initialSshPort, type LinuxAccountResult, type LinuxAccountInput, type RootPolicy, isRootPolicy, validAccountSshPort, validLinuxUsername } from '../../../shared/linuxAccount'
import { accountLoginKeys, credentialOption, matchesAccountKey, type CredentialMeta } from '../../../shared/vault'
import { securityState } from '../security'
import { notify } from '../tips'
import RootSessionNotice from './RootSessionNotice.vue'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'
import PasswordVisibilityButton from './ui/PasswordVisibilityButton.vue'
import Select from './ui/Select.vue'

const props = defineProps<{ tool:LoginTool; recovery?:LinuxAccountResult; host: Host; sessionId: string; visible: boolean; vaultRevision?: number; shellRevision?: number }>()
const emit = defineEmits<{ recovery:[value?:LinuxAccountResult]; back: []; openAccount: [username:string, port:number, credentialId?:string]; portSaved:[port:number,finished:boolean]; loginSaved:[username:string,port:number,finished:boolean] }>()
const initializing=props.tool==='init'
const managing=props.tool==='accounts'
const initialized=ref<boolean>(false)
const initChecked=ref(!initializing)
const originalUser=()=>managing && props.host.username!=='root'?props.host.username:'devops'
const username=ref(originalUser()), rootPassword=ref(''), revealed=ref(false), sudo=ref(initializing), credentialIds=ref<string[]>([])
const directRoot=ref<boolean>()
const shellRoot=ref(false)
const existingMode=computed(()=>managing && props.host.username!=='root' && username.value===props.host.username)
const createUser=ref(initializing)
const saveLogin=ref(false)
const editPort=ref(props.tool==='port'||(initializing && props.host.port===22))
const rotate=ref(initializing||props.tool==='password')
const creating=computed(()=>managing ? !existingMode.value : createUser.value)
const switchLogin=computed(()=>creating.value && (initializing || saveLogin.value))
const policyLabels={yes:'允许登录','prohibit-password':'仅密钥登录',no:'禁止登录','forced-commands-only':'仅限强制命令'}
const policyOptions=(['no','prohibit-password','yes'] as const).map(value=>({value,label:policyLabels[value]}))
const currentPolicy=ref<RootPolicy|'forced-commands-only'>()
const policy=ref('')
const policyError=ref('')
const changePolicy=computed(()=>isRootPolicy(policy.value) && (initializing || policy.value!==currentPolicy.value))
const requiresAdmin=computed(()=>changePolicy.value && policy.value!=='yes' && creating.value && !sudo.value)
const title=accountToolNames[props.tool]
const adminState = ref<'loading'|'enabled'|'disabled'|'unknown'>('loading')
const keyRefresh = ref(0)
let silentRefresh = -1
const permissionError = ref('')
const permissionRefresh = ref(0)
const checkingPermission = ref(false)
const permissionNotice = ref<HTMLElement>()
const proposedPort = ref(String(initialSshPort(props.host.port)))
const changingPort = computed(() => editPort.value && Number(proposedPort.value) !== props.host.port)
const needsVerification=computed(()=>!creating.value && changingPort.value)
const needKeys=computed(()=>managing || creating.value || needsVerification.value)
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
const usesRemoteKey = computed(()=>availableKeys.value.some(key=>key.remote && credentialIds.value.includes(key.id)))
const keyOptions = computed(() => availableKeys.value.map(credentialOption))
watch(username, () => { if (managing) sudo.value = false })
watch(availableKeys, available=>{
  credentialIds.value=credentialIds.value.filter(id=>available.some(key=>key.id===id))
}, {flush:'sync'})
const portValid = computed(() => /^\d+$/.test(proposedPort.value) && validAccountSshPort(Number(proposedPort.value), props.host.port))
const canEdit = computed(() => initChecked.value && !initialized.value && !permissionError.value && shellRoot.value)
const canSubmit = computed(() => canEdit.value && !checkingPermission.value && !busy.value)
const canApply = computed(() => {
  if(!canSubmit.value || existingMode.value || requiresAdmin.value || (needKeys.value && loading.value))return false
  if(editPort.value && (!portValid.value || (!initializing && !changingPort.value)))return false
  if(needsVerification.value && !verificationId.value)return false
  if(rotate.value && !rootPassword.value)return false
  if(props.tool==='policy' && (!currentPolicy.value || !changePolicy.value))return false
  if(creating.value)return validLinuxUsername(username.value) && username.value!=='root' && credentialIds.value.length>0
  return changingPort.value || rotate.value || changePolicy.value
})
const recovering=ref(false)
watch(()=>props.recovery,value=>{
  if(value && value.recoveryTool!=='policy'){
    recovering.value=true
    result.value=value
    if(value.port)proposedPort.value=String(value.port)
    rootPassword.value=''
  }
},{immediate:true})
const retryPort = computed(() => !initializing && result.value?.pendingStep==='port' && directRoot.value===false)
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

watch([() => props.visible, () => props.sessionId, permissionRefresh, () => securityState.locked], async ([visible, sessionId, refresh, locked], previous, onCleanup) => {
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
    if(initializing && !result.value){
      initChecked.value=false
      shellRoot.value=false
      const used=await window.termdesk!.ssh.initializationUsed(sessionId)
      if(!current)return
      initialized.value=used
      initChecked.value=true
      if(used)return
    }
    const allowed = await window.termdesk!.ssh.isRootSession(sessionId)
    if (!current) return
    const [verifiedRoot, admin] = await Promise.all([
      window.termdesk!.ssh.terminalAccountRoot(sessionId),
      managing && !allowed && !result.value ? readAdminState(sessionId) : 'loading' as const
    ])
    if (!current) return
    let elevated=verifiedRoot
    if(props.tool==='policy' && !result.value){
      currentPolicy.value=undefined
      policyError.value=''
      if(elevated){
        try {
          const value=await window.termdesk!.ssh.rootLoginPolicy(sessionId)
          if(!current)return
          currentPolicy.value=value
          policy.value=isRootPolicy(value)?value:''
          if(!allowed)elevated=await window.termdesk!.ssh.terminalAccountRoot(sessionId)
        }catch(error){if(current)policyError.value=message(error)}
      }
      if(!current)return
    }
    directRoot.value = allowed
    shellRoot.value = elevated && props.shellRevision === revision
    adminState.value = admin
    permissionError.value = ''
    if (refresh && previous[2] !== refresh && refresh !== silentRefresh && !policyError.value) {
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
  if (result.value || props.tool==='password' || props.tool==='policy') return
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
watch([rotate, shellRoot, () => props.visible, () => securityState.locked], ([init, elevated, visible, locked]) => {
  if (!elevated || !visible || !init) { revealed.value=false;rootPassword.value='' }
  if (init && elevated && visible && canEdit.value && !locked && !busy.value && !result.value && !rootPassword.value) rootPassword.value = generateRootPassword()
})
watch(() => securityState.locked, locked => { if (locked) { rootPassword.value = ''; revealed.value = false; shellRoot.value = false } }, {flush:'sync'})
watch(() => props.shellRevision, () => { shellRoot.value = false })

function requestInput():LinuxAccountInput{
  const port=changingPort.value ? Number(proposedPort.value) : props.host.port
  const rootPolicy=isRootPolicy(policy.value)?policy.value:undefined
  if(creating.value){
    const account={username:username.value,port,sudo:sudo.value,credentialIds:[...credentialIds.value]}
    if(!switchLogin.value)return {...account,mode:'terminal'}
    if(managing)return {...account,mode:'bind'}
    const init={...account,mode:'initialize' as const,...(rootPolicy?{rootPolicy}:{})}
    return rotate.value?{...init,rootPassword:rootPassword.value}:{...init,rotateRoot:false as const}
  }
  const user={username:props.host.username,sudo:false as const,...(initializing?{oneClick:true as const}:{})}
  if(changingPort.value && !rotate.value && !rootPolicy)return {...user,mode:'port',port,credentialId:verificationId.value}
  return {...user,mode:'maintenance',...(changingPort.value?{port,credentialId:verificationId.value}:{}),
    ...(rootPolicy?{rootPolicy}:{}),...(rotate.value?{rootPassword:rootPassword.value}:{})}
}
async function submit() {
  if ((initializing && result.value) || !canSubmit.value || (result.value ? !result.value.pendingStep || (retryPort.value && !portValid.value) : !canApply.value)) return
  busy.value = true
  try {
    const api=window.termdesk!.ssh
    const request=result.value?.pendingStep
      ? api.retryAccountKey(props.sessionId,result.value.username,'',retryPort.value ? Number(proposedPort.value) : undefined)
      : api.createAccount(props.sessionId,requestInput())
    rootPassword.value=''
    revealed.value=false
    const response=await request
    result.value=response
    if(initializing){
      initialized.value=true
      if(response.recoveryTool)emit('recovery',response)
    }else if(props.tool==='policy' && props.recovery && response.rootPolicy){
      emit('recovery')
    }else if(recovering.value){
      if(response.pendingStep)emit('recovery',{...response,recoveryTool:props.recovery?.recoveryTool})
      else emit('recovery')
    }
    const finished=response.pendingStep!=='finish'
    if(response.port && (response.portSaved || !response.pendingStep || ['finish','policy'].includes(response.pendingStep))){
      if(recovering.value ? !response.maintenance && !response.portOnly : switchLogin.value)emit('loginSaved',response.username,response.port,finished)
      else if(response.port!==props.host.port)emit('portSaved',response.port,finished)
    }
  } catch (e) {
    const reason = message(e)
    if(initializing && reason===ALREADY_INITIALIZED)initialized.value=true
    else if (!result.value && reason === ROOT_SESSION_REQUIRED) {
      shellRoot.value = false
      await nextTick()
      permissionNotice.value?.scrollIntoView({block:'nearest'})
    } else notify(reason,'error')
  } finally {
    busy.value = false
    if (!result.value || (!initializing && result.value.pendingStep)) recheckAfterApply()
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

function resetForm() {
  recovering.value=false
  revealed.value=false
  proposedPort.value=String(initialSshPort(props.host.port))
  username.value=originalUser()
  createUser.value=initializing
  saveLogin.value=false
  editPort.value=props.tool==='port'||(initializing && props.host.port===22)
  rotate.value=initializing||props.tool==='password'
  policy.value=''
  currentPolicy.value=undefined
  rootPassword.value=''
  sudo.value=initializing
  credentialIds.value=[]
  result.value=undefined
}
watch(()=>props.host.port,port=>{
  if(!busy.value && !result.value)proposedPort.value=String(initialSshPort(port))
})
function openCreatedAccount() {
  const account = result.value
  if (!account?.port || account.pendingStep) return
  emit('openAccount',account.username,account.port,switchLogin.value ? undefined : accountLoginKeys(account.credentialIds)[0])
}
function back() {
  if (busy.value) return
  if (initializing || !result.value?.pendingStep)resetForm()
  emit('back')
}
</script>
<template>
  <section class="terminal-tool-panel account-panel" :aria-label="title">
    <ToolHeader :title="title" refresh-label="刷新权限" :busy="busy" :refreshing="checkingPermission" @back="back" @refresh="refreshPermission"/>
    <p class="endpoint">{{ host.username }}@{{ host.address }}:{{ host.port }}</p>
    <div v-if="!initialized && initChecked && directRoot !== undefined && !shellRoot && (!result || result.pendingStep)" ref="permissionNotice">
      <RootSessionNotice/>
    </div>
    <p v-if="permissionError" role="alert">{{ permissionError }}</p>

    <div v-if="initializing && !result && initialized" class="account-result" role="status">
      <strong>此主机已执行过一键初始化</strong>
      <p>如需调整配置，请返回常用功能，选择对应的单独操作。</p>
    </div>
    <div v-else-if="!initChecked || directRoot===undefined" class="group row" role="status">{{ checkingPermission?'正在检查主机状态…':'请刷新后重试' }}</div>
    <form v-else @submit.prevent="!result && submit()">
      <template v-if="!result">
        <section v-if="initializing">
          <h3>选择初始化项目</h3>
          <div class="group">
            <label class="row"><span>创建运维账号</span><input v-model="createUser" type="checkbox" :disabled="busy || !canEdit"/></label>
            <label class="row"><span>修改 SSH 端口</span><input v-model="editPort" type="checkbox" :disabled="busy || !canEdit"/></label>
            <label class="row"><span>禁止 root 通过 SSH 登录</span><input v-model="policy" true-value="no" false-value="" type="checkbox" :disabled="busy || !canEdit"/></label>
            <label class="row"><span>修改 root 密码</span><input v-model="rotate" type="checkbox" :disabled="busy || !canEdit"/></label>
          </div>
        </section>
        <section v-if="creating || managing">
          <h3>运维账号</h3>
          <div class="group">
            <label class="row"><span>用户名</span><Input v-if="initializing || shellRoot || !existingMode" v-model="username" label="用户名" required maxlength="32" autocomplete="off" :disabled="busy || !canEdit"/><span v-else>{{ host.username }}</span></label>
            <p v-if="!existingMode && username && !validLinuxUsername(username)" class="field-error" role="alert">用户名须以小写字母或下划线开头，可含数字和短横线。</p>
            <p v-if="!existingMode && username==='root'" class="field-error" role="alert">请填写普通账户的用户名。</p>
            <div v-if="!existingMode" class="row">
              <span>SSH 公钥</span>
              <Select wide-menu v-model:selected-values="credentialIds" label="SSH 公钥（可多选）" :options="keyOptions" :disabled="busy || !canEdit || loading || !keyOptions.length">
                <template #value><span>{{ loading ? '加载中…' : credentialIds.length ? '已选 '+credentialIds.length+' 把' : keyOptions.length ? '选择公钥' : '无匹配的公钥' }}</span></template>
              </Select>
            </div>
            <label v-if="creating" class="row admin">
              <span>允许 sudo 和 su<small v-if="usesRemoteKey">请用「客户端授权」登录，每次提权时在 Mac 上确认</small><small v-else>开启后，{{ username || '该账号' }} 可用所选密钥提权</small></span>
              <input v-model="sudo" type="checkbox" role="switch" :disabled="busy || !canEdit || !credentialIds.length"/>
            </label>
            <label v-if="creating && managing" class="row admin">
              <span>切换主机登录账号<small>验证成功后更新主机库</small></span>
              <input v-model="saveLogin" type="checkbox" role="switch" :disabled="busy || !canEdit"/>
            </label>
          </div>
          <p v-if="creating" class="hint">已启用 SSH 白名单（AllowUsers）时，自动加入新账号，保留原有规则。</p>
          <p v-if="requiresAdmin" class="field-error">禁止 root 登录前，需要为运维账号开启 sudo 和 su。</p>
          <p v-if="initializing" class="hint">验证通过后，主机库将使用新账号和所选密钥登录。</p>
          <p v-if="existingMode" class="hint">输入其他用户名可创建运维账号。</p>
          <p v-else-if="managing && host.username!=='root'" class="hint"><button type="button" class="restore" :disabled="busy" @click="resetForm">返回管理 {{ host.username }}</button></p>
          <p v-if="!existingMode && validLinuxUsername(username) && username!=='root' && !keyError && !loading && !keyOptions.length" class="hint">请先在密钥管理中登记用户名为 {{ username }} 的 SSH 密钥或 YubiKey。</p>
          <Button v-if="creating && managing && directRoot" variant="ghost" :disabled="!canSubmit || username==='root' || !validLinuxUsername(username)" @click="enableSu">为已有账户启用 su</Button>
        </section>
        <div v-if="existingMode">
          <AccountAuthorizedKeys :session="sessionId" :username="host.username" :endpoint="host.username+'@'+host.address+':'+host.port" :visible="visible&&!securityState.locked" :refresh="keyRefresh" :permitted="shellRoot&&!permissionError" :checking="checkingPermission" :admin="adminState" :keys="availableKeys" :keys-loading="loading" @busy="busy=$event" @settled="recheckAfterApply"/>
        </div>
        <section v-if="editPort">
          <h3>SSH 端口</h3>
          <div class="group">
            <div class="row">
              <span>新端口</span>
              <div class="port-values">
                <span>{{ host.port }}</span><ArrowRight aria-hidden="true"/>
                <Input v-model="proposedPort" label="新 SSH 端口" inputmode="numeric" autocomplete="off" :aria-invalid="!portValid" :disabled="busy || !canEdit"/>
              </div>
            </div>
            <div v-if="!creating" class="row">
              <span>登录验证</span>
              <Select v-model="verificationId" wide-menu label="新端口验证凭据" :options="verificationOptions" :disabled="busy || !canEdit || loading || !verificationOptions.length" placeholder="选择凭据"/>
            </div>
          </div>
          <p v-if="!portValid" class="field-error">请输入 20000–59999 的整数。</p>
          <p v-else-if="!changingPort" class="hint">{{ initializing?'将保留当前 SSH 端口。':'请输入与当前端口不同的新端口。' }}</p>
          <p v-else class="hint">端口变更影响所有账号。请先放行外部防火墙和端口映射，验证新端口登录成功后才会关闭旧端口。</p>
          <p v-if="needsVerification && !loading && !keyError && !verificationOptions.length" class="hint">请先在密钥管理中登记 {{ host.username }} 的{{ host.auth==='key' ? '登录密钥' : '登录密码' }}。</p>
        </section>
        <p v-if="needKeys && keyError" role="alert">{{ keyError }}</p>
        <section v-if="tool==='policy'">
          <h3>root SSH 登录</h3>
          <div class="group">
            <div class="row"><span>当前策略</span><span>{{ currentPolicy?policyLabels[currentPolicy]:'待检查' }}</span></div>
            <div class="row"><span>新策略</span>
              <Select v-model="policy" class="root-policy" label="root 登录策略" :options="policyOptions" :disabled="busy || !canEdit || !currentPolicy" placeholder="选择策略"/>
            </div>
          </div>
          <p v-if="policyError" role="alert">{{ policyError }}</p>
          <p class="hint">仅修改 SSH 的 PermitRootLogin。显示的策略按当前连接条件核对，其他认证限制仍然有效。不会影响本地 su 和现有会话。</p>
        </section>
        <p v-if="changePolicy && policy!=='yes'" class="hint">{{ creating?'将通过新账号实际登录并验证 sudo。验证失败时保留原策略。':'请在本窗口保留一个已登录同一主机并取得 root 权限的普通账号会话。' }}</p>
        <section v-if="rotate && shellRoot">
          <h3>root 新密码</h3>
        <div v-if="rootPassword" class="group secret">
          <Input v-model="rootPassword" label="root 新密码" :type="revealed ? 'text' : 'password'" readonly autocomplete="off" spellcheck="false"/>
          <PasswordVisibilityButton size="icon-sm" :aria-label="revealed ? '隐藏 root 密码' : '显示 root 密码'" :title="revealed ? '隐藏密码' : '显示密码'" @click="revealed=!revealed"><EyeOff v-if="revealed"/><Eye v-else/></PasswordVisibilityButton>
          <Button variant="ghost" size="icon-sm" aria-label="复制 root 密码" title="复制密码" @click="copyPassword"><Copy/></Button>
        </div>
          <p class="hint">随机密码将加密保存在主机记录中，导出需验证工作区 YubiKey。原密码凭据不会被覆盖。</p>
          <p v-if="!switchLogin && host.username==='root' && host.auth==='password'" class="hint">请先保存新密码。下次用 root 登录时需使用新密码。</p>
        </section>
        <div v-if="!existingMode" class="actions">
          <Button type="submit" variant="primary" :disabled="!canApply">{{ busy?'正在执行…':managing?'创建新账户':tool==='policy'?'应用登录策略':title }}</Button>
        </div>
      </template>
    </form>
    <div v-if="result" class="account-result" role="status">
      <p v-if="result.port && (creating || editPort)">{{ result.pendingStep ? '目标登录地址' : '新登录地址' }} · {{ result.username }}@{{ host.address }}:{{ result.port }}</p>
      <strong v-if="recovering">{{ result.pendingStep?'初始化步骤待重试':'已完成重试' }}</strong>
      <template v-if="creating && !recovering">
        <strong>{{ result.username }} 账户已创建</strong>
        <span>{{ result.sudo ? (result.pendingStep === 'sudo' || result.pendingStep === 'keys' ? 'sudo 和 su 待配置' : '已配置 sudo 和 su') : '未授予 sudo 权限' }}</span>
        <span>{{ result.keyStatus === 'installed' ? '已登记 '+result.credentialIds.length+' 把 SSH 公钥' : 'SSH 公钥待登记' }}</span>
      </template>
      <span v-if="result.allowUsers==='added'">已将 {{ result.username }} 加入 SSH 白名单</span>
      <span v-else-if="result.allowUsers==='source'">已将 {{ result.username }} 加入 SSH 白名单，仅限当前来源 IP</span>
      <strong v-if="result.portSaved || (result.portOnly && !result.pendingStep)">SSH 端口已更新</strong>
      <strong v-if="result.rootPolicy">root 登录策略已更新为{{ policyLabels[result.rootPolicy] }}</strong>
      <strong v-if="result.passwordSaved">root 密码已更新并加密保存</strong>
      <label v-if="retryPort" class="group row"><span>新 SSH 端口</span><Input v-model="proposedPort" label="新 SSH 端口" inputmode="numeric" autocomplete="off" :aria-invalid="!portValid" :disabled="busy || !canEdit"/></label>
      <p v-if="retryPort && !portValid" class="field-error" role="alert">请输入 20000–59999 的整数。</p>
      <span v-if="result.pendingStep" role="alert">{{ {keys:'公钥登记未完成',sudo:'sudo 配置未完成',port:'新 SSH 监听尚未就绪',allowUsers:'SSH 白名单（AllowUsers）待处理',verify:'SSH 登录入口待验证',savePort:'新端口已验证，主机库端口尚未更新，请保留当前会话重试',finish:'新端口已验证，旧端口迁移待完成',root:'未确认 root 密码更新结果',policy:'root 登录策略未完成',save:rotate?'服务器 root 密码已更新，本地保存失败。请保留本会话，解锁后重试保存。':'主机登录信息未保存，请保留本会话重试。'}[result.pendingStep] }} {{ result.detail }}</span>
      <template v-if="initializing && result.pendingStep">
        <p v-if="result.recoveryTool">请返回常用功能，在「{{ accountToolNames[result.recoveryTool] }}」中处理。其余未执行项目请单独操作。</p>
        <Button @click="back">返回常用功能</Button>
      </template>
      <Button v-else-if="result.pendingStep" :disabled="!canSubmit || (retryPort && !portValid)" @click="submit">{{ busy ? '正在重试…' : '重试未完成步骤' }}</Button>
      <Button v-else-if="recovering || !creating" variant="primary" @click="back">完成</Button>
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
.row input[type=checkbox] { accent-color:var(--primary); cursor:pointer; }
.row input:disabled { cursor:default; }
.row + .row { border-top:1px solid var(--border); }
.row :deep(.input) { width:98px; min-width:0; height:27px; min-height:0; border-radius:5px; padding:2px 7px; text-align:right; background:var(--surface); font-size:13px; }
.port-values { gap:7px; }
.port-values svg { width:13px; }
.port-values :deep(input) { width:70px; text-align:center; font-family:inherit; }
.port-values :deep([aria-invalid=true]) { border-color:var(--destructive); }
.row :deep(.termdesk-select-trigger) { justify-content:flex-end; color:var(--muted-foreground); background:transparent; border-color:transparent; padding-right:0; }
.row :deep(.root-policy) { width:136px; }
.field-error { padding:2px 9px 6px; }
.restore { color:var(--primary); background:none; border:0; padding:0; font:inherit; cursor:pointer; overflow-wrap:anywhere; }
.restore:hover { text-decoration:underline; }
.admin { cursor:pointer; min-height:48px; overflow-wrap:anywhere; }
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
