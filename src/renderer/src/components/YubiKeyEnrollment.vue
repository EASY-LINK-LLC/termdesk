<script setup lang="ts">
import { createKeyNameEditor } from '../key-name-editor'
import { type DirectiveBinding, onBeforeUnmount, computed, ref, watch, nextTick } from 'vue'
import { CircleCheck, Key, Plus, Usb } from '@lucide/vue'
import { keyNameLimit, maxWorkspaceKeys, validKeyName, type PairedKey } from '../../../shared/security'
import Button from './ui/Button.vue'
import Input from './ui/Input.vue'

const props = defineProps<{
  rename?: (serial: number, name: string) => Promise<void>; keys: PairedKey[]
  busy: boolean
  vacant?: boolean
  filter?: string
}>()
const name = defineModel<string>({default:''})
const slots=defineSlots<{vacancy?():unknown;actions?(props:{item:PairedKey}):unknown}>()
const editingSerial=ref<number>()
const visibleKeys=computed(()=>{
  const query=props.filter?.trim().toLowerCase()
  return props.keys.map((item,index)=>({item,index})).filter(({item})=>
    !query || item.serial===editingSerial.value || item.name.toLowerCase().includes(query) || String(item.serial).includes(query))
})
const emit = defineEmits<{read:[];renameError: [error: unknown]}>()
const rows = ref<HTMLElement>()
const offset = computed(() => props.vacant ? 1 : 0)
const editor = createKeyNameEditor()
const vKeyName = {
  mounted(input: HTMLInputElement, { value }: DirectiveBinding<PairedKey>) {
    editor.bind(input, value.name, name => props.rename!(value.serial, name), error => emit('renameError', error))
  },
  updated(input: HTMLInputElement, { value, oldValue }: DirectiveBinding<PairedKey>) {
    // Role changes can renumber backups. Leave newer local edits untouched.
    if (value.name !== oldValue?.name && input.defaultValue === oldValue?.name && document.activeElement !== input)
      input.value = input.defaultValue = value.name
  }
}
defineExpose({ flushNames: editor.flush })
onBeforeUnmount(editor.dispose)
const full = computed(() => props.keys.length >= maxWorkspaceKeys)
const role = (i:number) => i ? '备用钥匙 ' + i : '主钥匙'

const pending = computed(() => role(props.keys.length))
function read() {
  if (!props.busy && !full.value && validKeyName(name.value)) emit('read')
}
function onEnter(event: KeyboardEvent) {
  event.preventDefault()
  if (!event.isComposing) read()
}
watch(() => props.keys, async (keys, previous) => {
  if (!slots.actions || keys.length <= previous.length) return
  await nextTick()
  if (rows.value)rows.value.scrollTop = keys[0].serial === previous[0]?.serial ? rows.value.scrollHeight : 0
}, {flush:'post'})
watch([() => props.keys.length, () => props.busy], async () => {
  if (props.busy || slots.actions) return
  await nextTick()
  if (!rows.value?.isConnected) return
  rows.value.scrollTop = rows.value.scrollHeight
  const form = rows.value.closest('form')
  const field = form?.querySelector<HTMLInputElement>('tfoot input')
  if (field) {
    field.focus({preventScroll:true})
    if (name.value === role(props.keys.length)) field.select()
  } else form?.querySelector<HTMLButtonElement>('button[type=submit]')?.focus({preventScroll:true})
}, {immediate:true, flush:'post'})
</script>

<template>
  <div class="enrollment-panel" :class="{managing:!!slots.actions}">
    <div class="summary" role="status">
      <strong>已登记 {{keys.length}} 把钥匙</strong>
      <span v-if="keys.length > maxWorkspaceKeys">旧版钥匙仍可使用，钥匙总数少于 {{maxWorkspaceKeys}} 把后可继续添加。</span>
      <span v-else-if="full && !slots.actions">钥匙已达上限，请核对钥匙名称和设备序列号。</span>
      钥匙总数 <b>{{keys.length}} / {{maxWorkspaceKeys}}</b>
      <span class="meter" aria-hidden="true"><i v-for="n in maxWorkspaceKeys" :key="n" :class="{filled:n<=keys.length}"/></span>
    </div>
    <table aria-label="YubiKey 登记列表">
      <thead><tr><th>钥匙类型</th><th>钥匙名称</th><th>设备序列号</th><th>状态</th><th v-if="slots.actions">操作</th></tr></thead>
      <tbody ref="rows">
        <tr v-if="vacant && slots.vacancy && !filter?.trim()">
          <th scope="row"><span class="badge main"><Plus aria-hidden="true" /></span>主钥匙</th>
          <td>空缺</td><td>—</td><td>未登记</td>
          <td class="row-actions"><slot name="vacancy" /></td>
        </tr>
        <tr v-if="!visibleKeys.length && slots.actions"><td colspan="5" class="empty-filter">未找到匹配的钥匙</td></tr>
        <tr v-for="{item:key,index:i} in visibleKeys" :key="key.serial" :class="{'key-row':!!slots.actions}">
          <th scope="row"><span class="badge" :class="{main:!i && !vacant}"><Usb/></span>{{role(i + offset)}}</th>
          <td class="key-name" :title="key.name">
            <input v-if="slots.actions" class="inline-name" :aria-label="role(i + offset) + '名称'" v-key-name="key"
              @focus="editingSerial = key.serial" @blur="editingSerial = undefined"
              :maxlength="keyNameLimit" :disabled="busy" autocomplete="off" spellcheck="false" autocorrect="off" autocapitalize="off" />
            <template v-else>{{ key.name }}</template>
          </td>
          <td class="serial">{{key.serial}}</td>
          <td class="verified"><CircleCheck/>{{slots.actions?'已配对':'已验证'}}</td>
          <td v-if="slots.actions" class="row-actions"><slot name="actions" :item="key"/></td>
        </tr>
      </tbody>
      <tfoot v-if="!slots.actions && !full">
        <tr>
          <th scope="row"><span class="badge"><Plus/></span>{{pending}}</th>
          <td><Input v-model="name" :label="keys.length?'备用钥匙名称':'主钥匙名称'" :placeholder="pending"
            :maxlength="keyNameLimit" :disabled="busy" autocomplete="off"
            @keydown.enter="onEnter"/></td>
          <td class="serial">待读取</td>
          <td><Button :disabled="busy || !validKeyName(name)" @click="read"><Key/>读取钥匙</Button></td>
        </tr>
      </tfoot>
    </table>
  </div>
</template>

<style scoped>
.enrollment-panel {overflow:hidden;border:1px solid var(--border);border-radius:13px;font-size:14px}
.summary,.meter,th[scope],.verified {display:flex;align-items:center}
.summary {height:58px;padding:0 20px;gap:10px;color:var(--muted-foreground);font-size:13px}
.summary strong {margin-right:auto;font-size:16px;color:var(--foreground)}
.summary b {font-size:14px;color:var(--foreground);font-variant-numeric:tabular-nums}
.meter {gap:3px}
.meter i {width:6px;height:12px;border-radius:2px;background:var(--border)}
.meter .filled {background:var(--primary)}
table,thead,tbody,tfoot {display:block;width:100%;text-align:left}
tr {display:grid;grid-template-columns:24% 34% 1fr 108px;align-items:center;padding:0 20px;min-height:58px}
th,td {padding:0;text-align:left;min-width:0}
th {font-weight:550}
th[scope] {gap:11px}
tr>:last-child {text-align:center}
thead tr {background:var(--surface);color:var(--muted-foreground);font-size:13px;min-height:38px;border-block:1px solid var(--border)}
tbody {max-height:min(290px,calc(90dvh - 424px));overflow:auto;overscroll-behavior:contain}
tbody tr + tr {border-top:1px solid var(--border)}
.badge {display:grid;place-items:center;width:32px;height:32px;border-radius:9px;background:var(--muted);color:var(--muted-foreground)}
.badge.main {color:var(--primary);background:var(--primary-soft)}
.key-name {overflow:hidden;white-space:nowrap;text-overflow:ellipsis;margin-right:16px}
.serial {font:13.5px ui-monospace,monospace}
.managing tr {grid-template-columns:21% minmax(0,1fr) 16% 14% 116px}
.managing tr>:nth-child(4) {text-align:center}
.managing .row-actions {display:flex;justify-content:center;gap:4px}
.row-actions :slotted(.button) {padding:0 8px;height:32px;font-size:12.5px}
.managing .empty-filter {grid-column:1/-1;color:var(--muted-foreground)}
.managing tbody {max-height:min(348px,calc(90dvh - 364px))}
@media(max-height:720px) {.managing tbody {max-height:calc(90dvh - 320px)}}
.inline-name {box-sizing:border-box;width:100%;height:32px;border:1px solid var(--border);border-radius:7px;background:var(--muted);font:inherit;color:inherit;text-overflow:ellipsis;padding:0 6px}
.inline-name:hover {border-color:var(--muted-foreground)}
.inline-name:focus {outline:none;border-color:var(--primary);background:var(--card)}
.verified {justify-content:center;color:var(--success);gap:6px;font-size:13px}
tfoot tr {min-height:70px;background:color-mix(in srgb,var(--primary) 6%,var(--card));border-top:1px solid var(--border)}
tfoot th {color:var(--primary)}
tfoot .badge {border:1px dashed currentColor;background:var(--card);color:inherit}
tfoot td:nth-child(3) {color:var(--muted-foreground)}
tfoot :deep(.input) {width:calc(100% - 30px);height:36px;background:var(--card);border-radius:8px}
tfoot .button {width:100%;height:36px;gap:7px;padding:0;color:var(--primary);font-size:13px;font-weight:550;border-color:color-mix(in srgb,var(--primary) 38%,var(--border));border-radius:8px;background:var(--card)}
tfoot .button:hover:enabled {background:var(--primary-soft)}
svg,.button :deep(svg) {width:16px;height:16px}
@media(max-height:720px) {
  .summary {height:48px}
  thead tr {min-height:34px}
  tbody tr {min-height:50px}
  tfoot tr {min-height:58px}
  tbody {max-height:calc(90dvh - 345px)}
}
</style>
