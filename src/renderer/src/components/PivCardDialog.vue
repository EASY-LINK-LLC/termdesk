<script setup lang="ts">
import { computed, onMounted, onBeforeUnmount, onDeactivated, ref, watch } from 'vue'
import { AlertCircle, Eye, EyeOff, Fingerprint, Info, KeyRound, LockKeyhole, RefreshCw, ShieldCheck, Usb } from '@lucide/vue'
import {certificateYears, defaultPinPolicy, pinLabels, touchLabels, policyWarning, type CardStatus, type PivOperation, type PinPolicy, type TouchPolicy} from '../../../shared/pivCard'
import { securityState } from '../security'
import { isPresentedKeyError } from '../../../shared/security'
import { notify } from '../tips'
import Dialog from './ui/Dialog.vue'
import Input from './ui/Input.vue'
import Button from './ui/Button.vue'
import Textarea from './ui/Textarea.vue'
import Select from './ui/Select.vue'

const emit = defineEmits<{close:[]}>()
const slot = ref('9A')
const slots = ['9A','9C','9D','9E',...Array.from({length:20},(_,i)=>(0x82+i).toString(16).toUpperCase())]
const purposes: Record<string,string> = {'9A':'登录认证','9C':'数字签名','9D':'密钥管理','9E':'卡片认证','84':'工作区解锁'}
const slotOptions = slots.map(value=>({value,label:value+' · '+(purposes[value] ?? '密钥协商')}))
const usage = computed(()=>slot.value==='9A'?'digitalSignature + clientAuth':['9C','9E'].includes(slot.value)?'digitalSignature':'keyAgreement')
const pinOptions = Object.entries(pinLabels).map(([value,label])=>({value,label}))
const touchOptions = Object.entries(touchLabels).map(([value,label])=>({value,label}))
const pinPolicy = ref<PinPolicy>(defaultPinPolicy(slot.value))
const touchPolicy = ref<TouchPolicy>('always')
const state = ref<CardStatus>()
const active = ref<PivOperation>()
type Step = PivOperation|'view'
const step = ref<Step>('generate')
const withCertificate=ref(true)
const years=ref('1')
const terms=certificateYears.map(n=>({value:String(n),label:n+' 年'}))
const signing=computed(()=>step.value==='selfsign'||(step.value==='generate'&&withCertificate.value))
const canSelfSign=computed(()=>!!state.value?.key&&(!state.value.previous||state.value.selfSigned))
const busy = computed(()=>!!active.value)
const details = computed(()=>state.value?.details)
const blocked = computed(()=>state.value?.slotError)
const repairing = computed(()=>step.value==='repair'&&!!state.value?.missingObjects)
const generating = computed(()=>!!state.value&&!blocked.value&&!state.value.key&&step.value==='generate')
const warning = computed(()=>{
  if(generating.value)return policyWarning(slot.value,pinPolicy.value,touchPolicy.value)
  const s=state.value
  return s?.pinPolicy&&s.touchPolicy?policyWarning(s.slot,s.pinPolicy,s.touchPolicy):''
})
const csrWithoutPin = computed(()=>step.value==='csr'&&state.value?.pinPolicy==='never')
const signingPrompt = computed(()=>state.value?.touchPolicy==='never'?'正在签署申请…':state.value?.touchPolicy==='cached'?'按需触摸钥匙签署申请…':'请触摸钥匙签署申请…')
const ready = computed(()=>!busy.value && (!blocked.value||repairing.value) && state.value?.slot===slot.value &&
  !(state.value.objectReadError&&['generate','selfsign','import','repair'].includes(step.value)))
const readError = ref('')
const readingSlot = ref('')
const fields = ref<HTMLElement>()
const pin=ref(''), management=ref(''), newValue=ref(''), repeat=ref(''), certificate=ref(''), ca=ref('')
const protectManagement=ref(true), revealKey=ref(false)
const labels = {repair:'修复智能卡识别',inspect:'读取槽位',view:'查看槽位信息',generate:'生成槽位密钥',selfsign:'生成自签证书',csr:'签署证书申请',import:'验证并写入证书',pin:'更改 PIV PIN',puk:'更改 PIV PUK',management:'更改管理密钥'}
const selfLabel=computed(()=>state.value?.selfSigned?'续期自签证书':'生成自签证书')
const primaryLabel=computed(()=>{
  if(repairing.value)return '确认修复'
  if(blocked.value)return '只读'
  if(step.value==='view'||step.value==='selfsign')return canSelfSign.value?selfLabel.value:'完成'
  if(generating.value&&withCertificate.value)return '生成密钥和证书'
  return labels[step.value]
})
const initial = computed(()=>['pin','puk','management'].includes(step.value))
const options = computed(()=>{
  if(blocked.value)return []
  const actions:Step[]=state.value?.key?['view']:slot.value!=='9A'?['generate']:['generate','pin','puk','management']
  if(canSelfSign.value)actions.push('selfsign')
  if(state.value?.key&&!state.value.selfSigned)actions.push('csr','import')
  return actions.map(value=>({value,label:value==='selfsign'?selfLabel.value:labels[value]}))
})
const status = computed(()=>{
  if(readingSlot.value) return '读取 '+readingSlot.value+'…'
  if(readError.value) return '读取失败'
  if(!state.value) return '正在读取'
  if(blocked.value) return details.value?'槽位已占用':'槽位状态未知'
  if(state.value.selfSigned) return '已自签'
  if(state.value.expiry) return '已写入证书'
  return state.value.key?'已有密钥':'槽位为空'
})
const hint = computed(()=>{
  if(repairing.value)return '仅补齐当前设备缺失的识别信息，不改动任何槽位的密钥、证书、PIN 或触摸策略。'
  if(step.value==='view')return state.value?.selfSigned?'续期沿用当前密钥。':state.value?.previous?'外部签发的证书不会被自签覆盖。':slot.value==='9A'?'使用自签模式登录前，请为现有密钥生成证书。':'密钥已可使用。仅在应用需要时生成证书。'
  if(step.value==='selfsign')return '使用当前密钥签署并写入证书，私钥和策略保持不变。'+(slot.value==='9A'?'证书含硬件证明和设备标识。':'')
  if(step.value==='management')return protectManagement.value?'请先更改出厂 PIN、PUK 并备份新密钥。启用后可凭 PIV PIN 读取卡内密钥。':'请单独备份新密钥。卡内不保存副本，后续制卡需手动输入管理密钥。'
  if(initial.value) return '仅适用于新卡。所有 PIV 槽位共用此设置，请先保存新值，避免多次输错导致锁卡。'
  if(step.value==='generate') return '密钥生成后策略无法修改。制卡仍需验证当前 PIN。新卡请先在 9A 更改出厂 PIN、PUK 和管理密钥。'
  if(step.value==='import') return state.value?.expiry?'续期将替换原证书，保留原密钥。请使用原签发机构提供的新证书。':'请分别粘贴单张 PEM 证书。写入前会核对公钥、证书用途和有效期。'
  if(state.value?.csr) return '请通过可信渠道将以下两份 PEM 交给签发管理员。取得证书后选择「验证并写入证书」。'
  return '硬件证明包含设备标识，请只交给可信的签发管理员。'
})
let closed=false
function wipe(){pin.value=management.value=newValue.value=repeat.value='';revealKey.value=false}
function randomManagementKey(){
  const bytes=new Uint8Array(32)
  try{
    crypto.getRandomValues(bytes)
    revealKey.value=false
    newValue.value=repeat.value=Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('')
    notify('已生成随机管理密钥并填入确认栏')
  }catch{
    notify('无法生成随机管理密钥，请检查系统随机数服务','error')
  }finally{bytes.fill(0)}
}
function close(){closed=true;wipe();state.value=undefined;emit('close')}
onDeactivated(close)
onBeforeUnmount(()=>{closed=true;wipe()})
watch(()=>securityState.locked,locked=>{if(locked)close()},{flush:'sync'})
function select(value:string){
  wipe()
  protectManagement.value=true
  if(value==='repair')certificate.value=ca.value=''
  step.value=value as Step
  if(fields.value) fields.value.scrollTop=0
}
function changeSlot(value:string){
  if(busy.value||value===slot.value)return
  void run('inspect',value)
}
function submit(){
  if(!ready.value)return
  if(step.value==='view'){
    if(canSelfSign.value)select('selfsign')
    else close()
    return
  }
  void run(step.value)
}
async function run(operation:PivOperation,target=slot.value){
  if(busy.value||closed)return
  const inspect=operation==='inspect'
  if(!inspect&&(!ready.value||(operation==='repair'?!repairing.value:!options.value.some(item=>item.value===operation))))return
  if(!inspect&&initial.value&&(!newValue.value||newValue.value!==repeat.value)){
    notify('请输入新值并核对两次输入','error');return
  }
  if(operation==='management'&&!/^[0-9a-f]{64}$/i.test(newValue.value)){
    notify('新管理密钥需为 64 位十六进制','error');return
  }
  // Keep the last device and slot together until the next result is available.
  // Never carry secrets or previous device identifiers into a new inspection.
  const current=inspect?undefined:state.value
  active.value=operation
  let recheck=false
  let delay: ReturnType<typeof setTimeout> | undefined
  if(inspect){
    protectManagement.value=true
    certificate.value=ca.value=''
    wipe()
    if(state.value||readError.value){
      delay=setTimeout(()=>{if(!closed)readingSlot.value=target},350)
    }
  }
  try{
    const pending=window.termdesk!.pivCard!({slot:target,operation,serial:current?.serial,key:current?.key,previous:current?.previous,
      ...(operation==='generate'?{pinPolicy:pinPolicy.value,touchPolicy:touchPolicy.value}:{}),
      ...(operation==='management'?{protectManagement:protectManagement.value}:{}),
      ...((operation==='selfsign'||(operation==='generate'&&withCertificate.value))?{years:Number(years.value)}:{}),
      pin:pin.value,management:management.value,newValue:newValue.value,certificate:certificate.value,ca:ca.value})
    wipe()
    const result=await pending
    if(closed||securityState.locked)return
    if(result.slot!==target)throw new Error('槽位状态已变化，请重新读取')
    const sameSlot=state.value?.serial===result.serial&&state.value.slot===target
    if(!sameSlot){
      pinPolicy.value=defaultPinPolicy(target)
      touchPolicy.value='always'
      withCertificate.value=target==='9A'
      years.value='1'
    }
    slot.value=target
    readError.value=''
    state.value=result
    if(operation==='repair'){
      select(result.key||result.slotError?'view':'generate')
      notify(result.addedObjects?'智能卡识别信息已补齐':'CHUID 和 CCC 已齐全，无需修复')
      return
    }
    if(result.slotError){select('view');return}
    if(operation==='management'){
      notify(protectManagement.value?'管理密钥已更改，已启用 PIN 保护':'管理密钥已更改，未启用 PIN 保护')
      select('generate')
      return
    }
    if(operation==='generate'||operation==='selfsign'||(inspect&&(!sameSlot||!options.value.some(item=>item.value===step.value)))){
      select(result.key?'view':'generate')
    }
    if(operation==='import'){certificate.value=ca.value='';select('view')}
    if(operation==='csr'&&fields.value)fields.value.scrollTop=0
    if(!inspect)notify(operation==='csr'?'已生成证书申请，请交给签发管理员':result.selfSigned?'自签证书已写入并核验':labels[operation]+'成功')
  }catch(e){
    if(closed||securityState.locked||isPresentedKeyError(e))return
    const message=e instanceof Error?e.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'操作未完成，请重新读取钥匙'
    if(inspect){slot.value=target;state.value=undefined;readError.value=message}
    else {
      // A write may have succeeded before a later step failed. Only re-read,
      // never retry key generation or PIN verification on the user's behalf.
      recheck=['generate','selfsign','import','repair'].includes(operation)&&message!=='已取消制卡'
      notify(message,'error')
    }
  }finally{
    clearTimeout(delay)
    readingSlot.value=''
    wipe()
    active.value=undefined
  }
  if(recheck)await run('inspect',target)
}
onMounted(()=>run('inspect'))
</script>

<template>
  <Dialog :open="true" title="PIV 制卡管理" :title-icon="ShieldCheck" appearance="credential" :busy="busy"
    description="请只连接一把 YubiKey。已有私钥不会被覆盖。" @update:open="!$event&&close()">
    <form id="piv-card-form" class="piv-form" :class="{inspecting:active==='inspect'&&state}" :aria-busy="busy" @submit.prevent="submit">
      <div class="device">
        <Usb aria-hidden="true"/>
        <strong>YubiKey</strong>
        <span class="serial">{{state?.serial ?? '—'}}</span>
        <span class="slot-status" :class="{failed:!readingSlot&&readError, filled:!readingSlot&&state?.key}" role="status">{{status}}</span>
        <Button v-if="state?.missingObjects" size="sm" variant="ghost" class="repair" :disabled="busy" :title="'缺少 '+state.missingObjects"
          @click="select(repairing?(state.key||blocked?'view':'generate'):'repair')">{{repairing?'返回槽位':labels.repair}}</Button>
        <Button size="sm" variant="ghost" :disabled="busy" @click="run('inspect')"><RefreshCw aria-hidden="true"/>重新读取</Button>
      </div>
      <div class="selectors">
        <div class="field"><span>目标槽位</span>
          <Select :model-value="slot" :options="slotOptions" label="PIV 槽位" :disabled="busy" @update:model-value="changeSlot"/>
        </div>
        <div class="field"><span>制卡操作</span>
          <div v-if="repairing" class="readonly-action"><Usb/>{{labels.repair}}</div>
          <div v-else-if="blocked" class="readonly-action"><LockKeyhole/>仅查看槽位信息</div>
          <Select v-else :model-value="state?step:undefined" :options="state?options:[]" label="制卡操作" :disabled="busy||!state" @update:model-value="select">
            <template #value><span>{{state?(step==='selfsign'?selfLabel:labels[step]):readError?'等待读取槽位':'正在读取…'}}</span></template>
          </Select>
        </div>
      </div>
      <div v-if="generating" class="pair policy-inputs">
        <div class="field"><span>PIN 策略</span>
          <Select :model-value="pinPolicy" :options="pinOptions" label="PIN 策略" :disabled="busy" @update:model-value="pinPolicy=$event as PinPolicy"/>
        </div>
        <div class="field"><span>触摸策略</span>
          <Select :model-value="touchPolicy" :options="touchOptions" label="触摸策略" :disabled="busy" @update:model-value="touchPolicy=$event as TouchPolicy"/>
        </div>
      </div>
      <div v-else-if="state&&step==='management'" class="policy cert-choice management-policy">
        <label><input type="checkbox" v-model="protectManagement" :disabled="busy" @change="pin=''"/>使用 PIN 保护</label>
        <code>AES-256 · 固件 5.4.2+</code>
      </div>
      <div v-else class="policy">
        <template v-if="details">
          <span><KeyRound/>{{details.pinPolicy||'PIN 策略未知'}}</span>
          <span><Fingerprint/>{{details.touchPolicy||'触摸策略未知'}}</span>
          <code>{{details.algorithm||'算法未知'}} · {{details.origin||'来源未知'}}</code>
        </template>
        <span v-else-if="blocked||readError"><Info/>无法确认槽位策略</span>
        <span v-else-if="!state"><Info/>正在读取槽位策略</span>
        <template v-else>
          <span><KeyRound/>{{state.pinPolicy?pinLabels[state.pinPolicy]:'PIN 策略未知'}}</span>
          <span><Fingerprint/>{{state.touchPolicy?touchLabels[state.touchPolicy]:'触摸策略未知'}}</span>
          <code title="证书用途">{{usage}}</code>
        </template>
      </div>
      <div ref="fields" class="fields" :class="{compact:blocked||generating||step==='selfsign'||step==='import'||step==='management'||state?.csr}">
        <div v-if="readError" class="read-error" role="alert">
          <AlertCircle/><strong>无法读取槽位 {{slot}}</strong><span>{{readError}}</span>
          <span>请检查钥匙和智能卡接口，然后点击「重新读取」。</span>
        </div>
        <div v-else-if="!state" class="reading" aria-hidden="true"><i/><i/></div>
        <div v-else-if="repairing" class="hint blocked"><Info/>此 YubiKey 缺少 {{state.missingObjects}}</div>
        <template v-else>
          <div v-if="state.objectReadError" role="alert" class="hint blocked"><AlertCircle/>无法确认 CHUID 和 CCC 状态，请重新读取后再制卡。</div>
          <div v-else-if="state.macLogin==='reinsert'" class="hint blocked" role="status"><Info/><span><template v-if="state.addedObjects">已补齐 {{state.addedObjects}}。</template>写卡已完成，尚未确认 macOS 识别到 9A 证书。请重新插拔 YubiKey，再打开证书选择窗口，无需重复制卡。</span></div>
          <div v-else-if="!state.macLogin && state.addedObjects" class="hint blocked"><Info/>已补齐 {{state.addedObjects}}，请重新插拔 YubiKey 后再使用。</div>
          <div v-if="blocked" class="hint blocked"><Info/>{{blocked}}</div>
          <div v-if="state.key||details" class="key-info">
            <span>公钥 SHA-256</span>
            <span v-if="details&&!details.validUntil">{{details.certStatus}}</span>
            <span v-else-if="state.expiry&&!details">证书到期日 {{new Date(state.expiry).toLocaleDateString()}}</span>
            <code>{{state.key||details?.publicHash||'未能读取'}}</code>
          </div>
          <details v-if="details?.validUntil" :key="slot" class="certificate-info" :open="!!blocked||step==='view'">
            <summary>槽位证书 · {{new Date(details.validUntil).toLocaleDateString()}} 到期</summary>
            <dl>
              <dt>证书主体</dt><dd>{{details.subject||'未填写'}}</dd>
              <dt>签发者</dt><dd>{{details.issuer||'未填写'}}</dd>
              <dt>证书序列号</dt><dd>{{details.serialHex}}（十六进制）</dd>
              <dt>有效期</dt><dd>{{details.validFrom&&new Date(details.validFrom).toLocaleDateString()}} 至 {{new Date(details.validUntil).toLocaleDateString()}}</dd>
            </dl>
          </details>
        </template>
        <template v-if="state&&(!blocked||repairing)">
          <div v-if="generating||step==='selfsign'" class="cert-choice">
            <label v-if="generating"><input type="checkbox" v-model="withCertificate" :disabled="busy"/>同时生成自签证书</label>
            <span v-else>{{selfLabel}}</span>
            <div v-if="signing"><span>有效期</span><Select v-model="years" label="证书有效期" :options="terms" :disabled="busy"/></div>
          </div>
          <template v-if="step==='import'">
            <div class="pair">
              <label class="field">签发 CA 公共证书<Textarea v-model="ca" label="签发 CA 公共证书" placeholder="粘贴 CA 证书 PEM" :disabled="busy" required/></label>
              <label class="field">槽位证书<Textarea v-model="certificate" label="槽位证书" placeholder="粘贴槽位证书 PEM" :disabled="busy" required/></label>
            </div>
          </template>
          <div v-if="!csrWithoutPin&&step!=='view'" :class="step==='import'||generating||step==='selfsign'||(step==='management'&&protectManagement)?'pair':'credentials'">
            <label v-if="step!=='management'||protectManagement" class="field">
              {{step==='puk'?'当前 PUK':'PIV PIN'}}
              <Input v-model="pin" :label="step==='puk'?'当前 PUK':'PIV PIN'" :placeholder="step==='puk'?'输入当前 PUK':'输入当前 PIV PIN'" type="password" autocomplete="off" :disabled="busy" required/>
            </label>
            <label v-if="['management','generate','import','selfsign','repair'].includes(step)" class="field">当前管理密钥
              <Input v-model="management" label="当前管理密钥" type="password" autocomplete="off" :placeholder="initial?'输入十六进制管理密钥':'使用 PIN 保护的管理密钥时留空'" :disabled="busy" :required="initial"/>
            </label>
          </div>
          <template v-if="step==='management'">
            <div class="field">
              <label for="new-management-key">新管理密钥</label>
              <div class="management-key">
                <Input id="new-management-key" v-model="newValue" label="新管理密钥" :type="revealKey?'text':'password'" autocomplete="new-password" placeholder="64 位十六进制" :disabled="busy" required/>
                <Button variant="ghost" size="icon-sm" :aria-label="revealKey?'隐藏新管理密钥':'显示新管理密钥'" :disabled="busy||!newValue" @click="revealKey=!revealKey">
                  <EyeOff v-if="revealKey"/><Eye v-else/>
                </Button>
                <Button size="sm" variant="ghost" :disabled="busy" @click="randomManagementKey"><RefreshCw/>随机生成</Button>
              </div>
            </div>
            <label class="field">确认新管理密钥<Input v-model="repeat" label="确认新管理密钥" type="password" placeholder="再次输入或随机生成" autocomplete="new-password" :disabled="busy" required/></label>
          </template>
          <div v-else-if="initial" class="pair">
            <label class="field">新值<Input v-model="newValue" label="新值" type="password" autocomplete="new-password" placeholder="6 至 8 字节" :disabled="busy" required/></label>
            <label class="field">确认新值<Input v-model="repeat" label="确认新值" type="password" placeholder="再次输入新值" autocomplete="new-password" :disabled="busy" required/></label>
          </div>
          <div v-if="warning&&!repairing" class="hint blocked"><AlertCircle aria-hidden="true"/>{{warning}}</div>
          <div class="hint"><Info aria-hidden="true"/>{{hint}}</div>
          <div v-if="step==='csr'&&state.csr" class="pair">
            <label class="field">证书申请 CSR<textarea readonly :value="state.csr" @focus="($event.target as HTMLTextAreaElement).select()"/></label>
            <label class="field">硬件证明与设备证书<textarea readonly :value="state.attestation" @focus="($event.target as HTMLTextAreaElement).select()"/></label>
          </div>
        </template>
      </div>
    </form>
    <template #footer>
      <span class="footer-note" role="status"><LockKeyhole/>{{repairing?(busy?'正在修复，请勿拔出钥匙…':'仅补齐缺失的识别信息'):blocked?'当前槽位只读，可切换其他槽位':active==='csr'?signingPrompt:active&&active!=='inspect'?'正在处理，请勿拔出钥匙…':step==='management'?'新卡初始化 · 全卡共用':generating?'P-256 · '+usage:'P-256 私钥保留在钥匙内'}}</span>
      <Button :disabled="busy" @click="close">取消</Button>
      <Button variant="primary" type="submit" form="piv-card-form" :class="{'read-only':blocked&&!repairing}" :disabled="!ready">{{primaryLabel}}</Button>
    </template>
  </Dialog>
</template>

<style scoped>
:global(.credential-dialog:has(.piv-form)){
  width:min(576px,calc(100vw - 32px));height:min(560px,calc(100dvh - 32px));max-height:none;
}
:global(.credential-dialog:has(.piv-form) .dialog-body){flex:1;min-height:0;overflow:hidden;padding:20px 24px 0}
:global(.credential-dialog:has(.piv-form) .dialog-footer){flex:none;align-items:center;border-top:1px solid var(--border);padding:15px 24px}
/* Avoid an opacity pulse during inspection, including on slow card reads. */
:global(.credential-dialog:has(.piv-form.inspecting) :disabled:not(.read-only)){opacity:1}
.piv-form{height:100%;display:flex;flex-direction:column;min-width:0;font-size:13px;line-height:18px}
.device,.policy,.policy span,.footer-note,.hint,.slot-status{display:flex;align-items:center}
.device{flex:none;min-height:46px;padding:6px 8px 6px 14px;gap:8px;background:color-mix(in srgb,var(--foreground) 4%,transparent);border:1px solid var(--border);border-radius:10px}
.device>svg{color:var(--primary)}
.device strong{font-weight:600}
.serial,code{font:12px/18px ui-monospace,Menlo,Consolas,monospace;user-select:text}
.serial,.policy,.footer-note,.key-info,.hint,.read-error{color:var(--muted-foreground)}
.device .button{height:30px;min-height:0;margin-left:auto;padding:0 8px;gap:6px}
.device .repair{color:var(--primary)}
.device .repair+.button{margin-left:0}
.device .button svg,.policy svg,.footer-note svg,.hint svg{flex:none;width:15px;height:15px}
.slot-status{flex:none;min-width:88px;justify-content:center;font-size:12px;background:var(--primary-soft);color:var(--primary);padding:2px 8px;border-radius:6px}
.slot-status.filled{background:color-mix(in srgb,var(--success) 10%,transparent);color:var(--success)}
.slot-status.failed{color:var(--destructive);background:transparent}
.selectors,.pair{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}
.selectors{flex:none;margin-top:18px}
.policy-inputs{flex:none;margin-top:14px;padding-bottom:16px;border-bottom:1px solid var(--border)}
.field{display:grid;grid-template-columns:minmax(0,1fr);gap:6px;font-weight:500}
.field :deep(.input){height:36px;font-size:13px;font-weight:400}
.readonly-action{display:flex;align-items:center;gap:7px;height:36px;padding:0 12px;border-radius:7px;border:1px solid var(--border);color:var(--muted-foreground);font-weight:400}
.readonly-action svg{width:14px;height:14px}
.policy{flex:none;gap:16px;padding:11px 0 16px;border-bottom:1px solid var(--border);font-size:12px}
.policy span,.footer-note{gap:6px}
.policy code{font-size:11px;margin-left:auto}
.fields{flex:1;min-height:0;display:flex;flex-direction:column;gap:13px;padding:16px 0;overflow:auto;scroll-padding-block:8px}
.fields>*{flex:none}
.credentials{display:grid;gap:13px}
.cert-choice,.cert-choice label,.cert-choice>div{display:flex;align-items:center;gap:8px}
.cert-choice{justify-content:space-between;min-height:32px;flex-wrap:wrap}
.cert-choice label{cursor:pointer}
.cert-choice input{margin:0;accent-color:var(--primary);width:15px;height:15px}
.cert-choice :deep(.input){width:100px;height:32px;font-size:13px}
.management-policy{padding:12px 0;color:var(--foreground)}
.management-policy code{color:var(--muted-foreground)}
.management-key{display:grid;grid-template-columns:minmax(0,1fr) auto auto;align-items:center;gap:4px}
.management-key .button{height:32px;gap:5px;color:var(--primary)}
.management-key .button svg{width:15px;height:15px}
.management-key :deep(.input){font-family:ui-monospace,Menlo,Consolas,monospace}
.fields.compact{gap:8px;padding-block:11px}
.management-policy + .fields{padding-block:9px;gap:7px}
.fields :deep(.input:focus-visible){outline-offset:-2px}
.key-info{display:flex;flex-wrap:wrap;justify-content:space-between;gap:3px;font-size:12px}
.key-info code{width:100%;overflow-wrap:anywhere;color:var(--foreground)}
.certificate-info{font-size:12px;border-top:1px solid var(--border);padding-top:8px}
.certificate-info summary{cursor:pointer;font-weight:500}
.certificate-info dl{display:grid;grid-template-columns:auto minmax(0,1fr);gap:5px 18px;margin:6px 0 0}
.certificate-info dt{color:var(--muted-foreground)}
.certificate-info dd{margin:0;overflow-wrap:anywhere;user-select:text;unicode-bidi:isolate}
.hint.blocked{color:var(--foreground);background:var(--primary-soft);border-radius:7px;padding:7px 10px}
.hint{align-items:flex-start;gap:7px;font-size:12px;line-height:18px}
.hint svg{margin-top:2px}
.footer-note{margin-right:auto;font-size:12px}
:global(.credential-dialog:has(.piv-form) .dialog-footer .button.primary){min-width:134px}
.fields :deep(textarea){display:block;width:100%;min-height:48px;height:48px;resize:vertical;font:12px/17px monospace;color:inherit;padding:6px 9px;background:var(--surface);border:1px solid var(--border);border-radius:7px}
.read-error{display:grid;justify-items:center;align-content:center;gap:6px;height:100%;text-align:center}
.read-error strong{color:var(--foreground)}
.read-error svg{color:var(--destructive)}
.reading{display:grid;gap:13px;animation:reveal .12s .12s backwards}
.reading i{display:block;margin-top:24px;height:36px;border-radius:7px;background:color-mix(in srgb,var(--foreground) 4%,transparent)}
@keyframes reveal{from{opacity:0}to{opacity:1}}
@media(max-height:510px),(max-width:510px){
  :global(.credential-dialog:has(.piv-form) .dialog-body){overflow:auto}
  .piv-form{height:auto;padding-bottom:4px}
  .fields{flex:none;overflow:visible}
  .policy{flex-wrap:wrap;gap:8px 12px}
  .policy code{margin-left:0}
  .footer-note{display:none}
}
@media(max-width:575px){
  .device{flex-wrap:wrap}
  .device:has(.repair){display:grid;grid-template-columns:auto auto minmax(0,1fr) auto}
  .device .repair{grid-column:1 / 4;margin-left:0}
  .device .serial{overflow-wrap:anywhere}
}
@media(max-width:450px){
  .selectors,.pair{grid-template-columns:minmax(0,1fr)}
  .device:not(:has(.repair)) .slot-status{order:1}
}
</style>
