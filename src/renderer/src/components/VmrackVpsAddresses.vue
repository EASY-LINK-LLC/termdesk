<script setup lang="ts">
import ActionTip from './ui/ActionTip.vue'
import {computed,onBeforeUnmount,onDeactivated,ref,watch} from 'vue'
import {Copy} from '@lucide/vue'
import {PopoverRoot,PopoverTrigger,PopoverPortal,PopoverContent} from 'reka-ui'
import type {VmrackServer} from '../../../shared/vmrack'
import {securityState} from '../security'
import {notify} from '../tips'

const props=defineProps<{server:Pick<VmrackServer,'address'|'additionalAddresses'>;query?:string;empty?:string}>()
const extra=computed(()=>props.server.additionalAddresses??[])
const search=computed(()=>props.query?.trim().toLowerCase())
const matches=(ip:string)=>!!search.value&&ip.toLowerCase().includes(search.value)
const mode=ref<'closed'|'preview'|'pinned'>('closed')
let timer:ReturnType<typeof setTimeout>|undefined
function cancelTimer(){clearTimeout(timer)}
function close(){cancelTimer();mode.value='closed'}
function preview(event:PointerEvent){
  cancelTimer()
  if(event.pointerType==='mouse'&&mode.value==='closed')timer=setTimeout(()=>{mode.value='preview'},160)
}
function leave(){
  cancelTimer()
  if(mode.value==='preview')timer=setTimeout(close,200)
}
function toggle(open:boolean){
  cancelTimer()
  mode.value=open?'pinned':'closed'
}
function pinPreview(event:MouseEvent){
  // A click on an already visible preview should keep it open.
  if(mode.value==='preview'){
    event.stopPropagation()
    toggle(true)
  }
}
async function copy(ip:string){
  try{await navigator.clipboard.writeText(ip);notify('公网 IP 已复制','success')}
  catch{notify('复制失败，请检查剪贴板权限','error')}
}
watch([()=>securityState.locked,()=>props.server.address,extra],close,{flush:'sync'})
onDeactivated(close)
onBeforeUnmount(cancelTimer)
</script>
<template>
  <span v-if="!server.address" class="no-public-ip">{{empty||'无公网 IP'}}</span>
  <div v-else class="vps-ips">
    <span class="ip-text" :title="server.address">{{server.address}}</span>
    <ActionTip label="复制主 IP"><button type="button" class="ip-copy" :aria-label="'复制主 IP '+server.address" @click="copy(server.address)"><Copy/></button></ActionTip>
    <PopoverRoot v-if="extra.length" :open="mode!=='closed'" @update:open="toggle">
      <PopoverTrigger as-child>
        <button type="button" class="more-ips" :class="{matched:extra.some(matches)}" :aria-label="'查看 '+extra.length+' 个附加公网 IP'"
          @pointerenter="preview" @pointerleave="leave" @click.capture="pinPreview">+{{extra.length}}</button>
      </PopoverTrigger>
      <PopoverPortal>
        <PopoverContent class="vps-ip-popover" side="bottom" align="center" :side-offset="6" :collision-padding="10" hide-when-detached
          @pointerenter="cancelTimer" @pointerleave="leave" @open-auto-focus="mode==='preview'&&$event.preventDefault()" @close-auto-focus.prevent>
          <div class="ip-heading">附加公网 IP<span>{{extra.length}}</span></div>
          <div class="ip-scroll">
            <div v-for="ip in extra" :key="ip" class="ip-row" :class="{matched:matches(ip)}">
              <span>{{ip}}</span>
              <ActionTip label="复制 IP"><button type="button" class="ip-copy" :aria-label="'复制 '+ip" @click="copy(ip)"><Copy/></button></ActionTip>
            </div>
          </div>
        </PopoverContent>
      </PopoverPortal>
    </PopoverRoot>
  </div>
</template>
<style scoped>
.vps-ips,.ip-heading,.ip-row{display:flex;align-items:center;gap:6px}
.vps-ips{min-width:0;max-width:100%}
.ip-text,.ip-row span{user-select:text;font-variant-numeric:tabular-nums}
.ip-text{max-width:24ch;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.no-public-ip,.ip-copy,.more-ips,.ip-heading{color:var(--muted-foreground)}
.ip-copy{display:grid;place-items:center;border-radius:5px;width:24px;height:24px;padding:0;flex:none}
.ip-copy svg{width:14px;height:14px}
.more-ips{flex:none;background:var(--control-background);padding:3px 7px;font:500 12px/16px var(--font-ui);border-radius:6px}
.more-ips:hover,.more-ips[aria-expanded=true],.matched,.ip-copy:hover{color:var(--primary);background:var(--primary-soft)}
:global(.vps-ip-popover){z-index:90;background:var(--popover,var(--card));color:var(--popover-foreground,var(--foreground));border:1px solid color-mix(in srgb,var(--foreground) 12%,var(--card));border-radius:11px;box-shadow:var(--popover-shadow,0 10px 34px rgb(0 0 0 / 22%));padding:6px;min-width:222px;max-width:min(360px,calc(100vw - 20px))}
.ip-heading,.ip-row{justify-content:space-between}
.ip-heading{font-size:12px;padding:6px 9px 10px;border-bottom:1px solid var(--toolbar-divider)}
.ip-scroll{overflow:auto;overscroll-behavior:contain;max-height:min(384px,calc(var(--reka-popover-content-available-height) - 56px))}
.ip-row{padding:4px 5px 4px 9px;gap:16px;border-radius:5px;font:13px/1.5 'Source Code Pro',monospace;overflow-wrap:anywhere}
.ip-row:hover{background:var(--control-background)}
</style>
