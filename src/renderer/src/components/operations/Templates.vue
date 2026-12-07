<script setup lang="ts">
import { nextTick, ref, useId } from 'vue'
import { ChevronDown, ChevronRight, Plus, ShieldCheck, Trash2 } from '@lucide/vue'
import { listPort, listRules, templateTypeLabel, newRule, parseRule, parseTemplates, type ListType, type FirewallRule, type FirewallTemplate } from '../../../../shared/operations'
import Button from '../ui/Button.vue'
import Select from '../ui/Select.vue'
import ListPortFields from './ListPortFields.vue'
import Dialog from '../ui/Dialog.vue'
import FirewallTable from './FirewallTable.vue'
import {templateRow} from '../../../../shared/firewallRows'
import RuleFields from './RuleFields.vue'
import { errorText } from './client'
import './template-library.css'

const props = defineProps<{
  templates: FirewallTemplate[]
  commit: (original: FirewallTemplate | undefined, next?: FirewallTemplate) => Promise<void>
}>()
const draft = ref<FirewallTemplate>(), original = ref<FirewallTemplate>()
const editor = ref(false), removing = ref(false), busy = ref(false), error = ref('')
const formId = useId(), form = ref<HTMLFormElement>(), ruleKeys = ref<string[]>([]), expanded = ref('')
const cancelDelete = ref<HTMLButtonElement>()

const kind = ref<ListType|'custom'>('allowlist')
const addresses = ref(''), portText = ref(''), protocol = ref<FirewallRule['protocol']>('tcp')
const types = [{value:'allowlist',label:'白名单'},{value:'blocklist',label:'黑名单'},{value:'custom',label:'自定义规则'}]

function open(item?: FirewallTemplate) {
  original.value = item ? JSON.parse(JSON.stringify(item)) : undefined
  draft.value = item ? JSON.parse(JSON.stringify(item)) : { id: crypto.randomUUID(), name: '', rules: [newRule()] }
  if (item && !item.type) {
    for (const rule of draft.value!.rules) if (rule.port === null) rule.protocol = 'all'
  }
  kind.value = item ? item.type ?? 'custom' : 'allowlist'
  addresses.value = item?.rules.map(r=>r.source).join('\n') ?? ''
  portText.value = String(item?.rules[0]?.port ?? '')
  protocol.value = item?.rules[0]?.protocol ?? 'tcp'
  ruleKeys.value = draft.value!.rules.map(() => crypto.randomUUID())
  expanded.value = ruleKeys.value[0]
  error.value = ''
  editor.value = true
}
function remove(item: FirewallTemplate) {
  original.value = item
  error.value = ''
  removing.value = true
}
function focusRule(key: string) {
  void nextTick(() => document.getElementById(key)?.focus())
}
function appendRule() {
  if (!draft.value || draft.value.rules.length >= 64) return
  error.value = ''
  const key = crypto.randomUUID()
  draft.value.rules.push(newRule())
  ruleKeys.value.push(key)
  expanded.value = key
  focusRule(key)
}
function removeRule(index: number) {
  if (!draft.value || draft.value.rules.length <= 1) return
  error.value = ''
  draft.value.rules.splice(index, 1)
  ruleKeys.value.splice(index, 1)
  expanded.value = ruleKeys.value[Math.min(index, ruleKeys.value.length - 1)]
  focusRule(expanded.value)
}
function sourceLabel(source:string) { return source === '0.0.0.0/0' ? '任意 IPv4' : source }
async function commit() {
  if (busy.value) return
  error.value = ''
  if (!removing.value && draft.value && kind.value==='custom') {
    for (const [i, rule] of draft.value.rules.entries()) {
      try {
        if (rule.port === null && rule.protocol !== 'all') throw new Error('请填写目标端口')
        parseRule(rule)
      }
      catch (failure) {
        expanded.value = ruleKeys.value[i]
        error.value = '规则 ' + (i + 1) + ' · ' + errorText(failure)
        focusRule(expanded.value)
        return
      }
    }
  }
  busy.value = true
  try {
    let next: FirewallTemplate | undefined
    if (!removing.value && draft.value) {
      const {id,name,rules}=draft.value
      const item = kind.value==='custom' ? {id,name,rules} : {
        id,name,type:kind.value,rules:listRules(addresses.value,kind.value,listPort(portText.value),protocol.value)
      }
      next=parseTemplates([item])[0]
    }
    await props.commit(original.value, next)
    editor.value = false
    removing.value = false
  } catch (failure) { error.value = errorText(failure) }
  finally { busy.value = false }
}
</script>

<template>
  <section class="ft-library" aria-label="防火墙模板">
    <header class="library-toolbar library-actions">
      <Button @click="open()"><Plus aria-hidden="true"/>新建模板</Button>
    </header>
    <div class="ft-content">
      <div v-if="!templates.length" class="ft-empty">
        <ShieldCheck aria-hidden="true"/>
        <h2>暂无防火墙模板</h2>
        <p>创建模板后，可在 SSH 会话中选用。</p>
      </div>
      <ul v-else class="ft-list" aria-label="防火墙模板">
        <li v-for="item in templates" :key="item.id">
          <button type="button" class="ft-open" :aria-label="'编辑 '+item.name" :title="item.name" @click="open(item)">
            <span class="ft-symbol"><ShieldCheck aria-hidden="true"/></span>
            <span class="ft-item-text"><strong>{{item.name}}</strong><small>{{templateTypeLabel(item.type)}} · {{item.rules.length}} {{item.type?'个地址':'条规则'}}</small></span>
          </button>
          <Button size="icon-sm" variant="ghost" class="ft-trash" :aria-label="'删除 '+item.name" :title="'删除 '+item.name" @click="remove(item)"><Trash2/></Button>
          <FirewallTable :rows="item.rules.map(templateRow)" :label="item.name + '的模板规则'"/>
        </li>
      </ul>
    </div>

    <Dialog v-model:open="editor" wide :title="original?'编辑防火墙模板':'新建防火墙模板'" :title-icon="ShieldCheck" :busy="busy"
      @open-auto-focus="event => { event.preventDefault(); form?.querySelector('input')?.focus() }">
      <form v-if="draft" :id="formId" ref="form" class="ft-editor" @input="error=''" @submit.prevent="commit">
        <label class="ft-name">模板名称
          <input v-model.trim="draft.name" class="input" required maxlength="80" placeholder="例如：Web 服务" :disabled="busy"/>
        </label>
        <label class="ft-name">模板类型<Select v-model="kind" label="模板类型" :options="types" :disabled="busy" @update:model-value="error=''"/></label>
        <template v-if="kind!=='custom'">
          <label class="ft-name">来源地址（每行一个 IPv4 或 CIDR）
            <textarea v-model="addresses" class="input ft-addresses" rows="7" spellcheck="false" required :disabled="busy" placeholder="192.0.2.10&#10;198.51.100.0/24"/>
          </label>
          <ListPortFields v-model:port="portText" v-model:protocol="protocol" :disabled="busy"/>
        </template>
        <template v-else>
        <div class="ft-section-head">
          <h3>规则 <span>{{draft.rules.length}}</span></h3>
          <Button class="ft-add" size="sm" variant="ghost" :disabled="busy || draft.rules.length >= 64" @click="appendRule"><Plus/>添加规则</Button>
        </div>
        <div class="ft-rules">
          <section v-for="(r,i) in draft.rules" :key="ruleKeys[i]" class="ft-rule">
            <div class="ft-rule-head">
              <button :id="ruleKeys[i]" type="button" class="ft-disclosure" :aria-expanded="expanded===ruleKeys[i]"
                @click="expanded=expanded===ruleKeys[i]?'':ruleKeys[i]">
                <component :is="expanded===ruleKeys[i]?ChevronDown:ChevronRight"/>
                <strong>规则 {{i+1}}</strong>
                <span v-if="expanded!==ruleKeys[i]">{{r.direction==='out'?'出站':'入站'}} · {{r.action==='allow'?'允许':'拒绝'}} · {{r.port ?? '全部端口'}}/{{r.port===null?'ALL':r.protocol.toUpperCase()}} · {{sourceLabel(r.source)}}</span>
              </button>
              <Button v-if="draft.rules.length>1" size="icon-sm" variant="ghost" class="ft-trash" :aria-label="'移除规则 '+(i+1)" :title="'移除规则 '+(i+1)" :disabled="busy" @click="removeRule(i)"><Trash2/></Button>
            </div>
            <RuleFields v-if="expanded===ruleKeys[i]" v-model="draft.rules[i]" :disabled="busy">
              <template #scope>
                <label>生效范围<input class="input" value="使用模板时选择" readonly/></label>
              </template>
            </RuleFields>
          </section>
        </div>
        </template>
      </form>
      <template #footer>
        <p v-if="error" class="ft-error" role="alert">{{error}}</p>
        <Button size="sm" :disabled="busy" @click="editor=false">取消</Button>
        <Button variant="primary" size="sm" type="submit" :form="formId" :disabled="busy || !draft?.name.trim()">{{busy?'正在保存…':'保存模板'}}</Button>
      </template>
    </Dialog>

    <Dialog v-model:open="removing" title="删除防火墙模板？" :title-icon="Trash2" :busy="busy"
      @open-auto-focus="event => { event.preventDefault(); cancelDelete?.focus() }">
      <div v-if="original" class="ft-delete">
        <strong>{{original.name}}</strong>
        <span>{{original.rules.length}} 条规则</span>
        <FirewallTable :rows="original.rules.map(templateRow)" :label="original.name + '的模板规则'"/>
        <p>已应用到主机的规则会保留。</p>
      </div>
      <template #footer>
        <p v-if="error" class="ft-error" role="alert">{{error}}</p>
        <button ref="cancelDelete" type="button" class="button outline sm" :disabled="busy" @click="removing=false">取消</button>
        <Button variant="destructive" size="sm" :disabled="busy" @click="commit">删除模板</Button>
      </template>
    </Dialog>
  </section>
</template>

<style scoped>
.ft-editor .ft-addresses { height:auto; min-height:7em; resize:vertical; font-family:ui-monospace,monospace; }
</style>
