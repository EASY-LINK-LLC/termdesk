<script setup lang="ts">
import {computed} from 'vue'
import {Disc3,ChevronDown,Check} from '@lucide/vue'
import type {CatalogOption} from '../../../shared/vmrackPurchase'
import HostSystemIcon from './HostSystemIcon.vue'
import Select from './ui/Select.vue'

const props=defineProps<{images:CatalogOption[];value:string;disabled:boolean;compact?:boolean}>()
defineEmits<{select:[id:string]}>()
const families=[
  ['CentOS',/\bcent[\s_-]*os/i],['Rocky Linux',/\brocky/i],['Ubuntu',/\bubuntu/i],
  ['Debian',/\bdebian/i],['Windows Server',/\bwindows/i],['AlmaLinux',/\balma[\s_-]*linux/i],
  ['Alpine Linux',/\balpine/i],['Fedora',/\bfedora/i],['openSUSE',/\bopensuse/i],
  ['Red Hat',/\b(?:red[\s_-]*hat|rhel)/i],['FreeBSD',/\bfreebsd/i]
] as const
const groups=computed(()=>{
  const buckets=new Map<string,CatalogOption[]>()
  for(const image of props.images){
    const family=families.find(([,pattern])=>pattern.test(image.label))?.[0]??'其他镜像'
    if(!buckets.has(family))buckets.set(family,[])
    buckets.get(family)!.push(image)
  }
  return [...families.map(([name])=>name),'其他镜像'].flatMap(name=>{
    const items=buckets.get(name)
    if(!items)return []
    const names=new Set<string>(),duplicates=new Set<string>()
    for(const item of items){if(names.has(item.label))duplicates.add(item.label);names.add(item.label)}
    const options=items.sort((a,b)=>b.label.localeCompare(a.label,'en',{numeric:true})).map(item=>({...item,label:duplicates.has(item.label)?item.label+' · '+item.value:item.label}))
    const selected=options.find(o=>o.value===props.value)
    const preview=(selected??options[0]).label
    const version=preview.toLowerCase().startsWith(name.toLowerCase())?preview.slice(name.length).replace(/^[\s_-]+/,''):''
    return [{name,options,selected,preview,version:version||preview}]
  })
})
</script>
<template>
<div class="os-grid" :class="{compact}" role="group" aria-label="系统镜像">
  <Select v-for="group in groups" :key="group.name" class="os-card" :class="{selected:group.selected}"
    :label="group.name+' 版本'" :aria-description="compact?(group.selected?'已选，':'可选版本，')+group.preview:undefined" :title="compact?group.preview:group.selected?.label??group.name" :model-value="group.selected?.value??''" :options="group.options" wide-menu :disabled="disabled" @update:model-value="$emit('select',$event)">
    <template #value>
      <svg v-if="group.name==='Windows Server'" class="os-icon windows" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M1 5.4 10 4.1v7.3H1zm10.3-1.5L23 2.2v9.2H11.3zM1 12.7h9v7.2l-9-1.3zm10.3 0H23v9.1l-11.7-1.7z"/></svg>
      <Disc3 v-else-if="group.name==='其他镜像'" class="os-icon" aria-hidden="true"/>
      <HostSystemIcon v-else :tags="[group.name]" class="os-icon" aria-hidden="true"/>
      <template v-if="compact">
        <Check v-if="group.selected" class="selection-check" aria-hidden="true"/>
        <strong class="family-name">{{group.name}}</strong>
        <span class="image-version"><span>{{group.version}}</span><ChevronDown aria-hidden="true"/></span>
      </template>
      <span v-else class="caption"><span>{{group.selected?.label??group.name}}</span><ChevronDown aria-hidden="true"/></span>
    </template>
  </Select>
</div>
</template>
<style scoped>
.os-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,max(140px,calc((100% - 30px)/4))),1fr));gap:10px}
.os-grid :deep(.os-card.input){width:100%;min-width:0;height:auto;min-height:88px;flex-direction:column;align-items:center;justify-content:center;gap:8px;padding:10px;border:1px solid var(--toolbar-divider);border-radius:8px;background:var(--card)}
.os-grid :deep(.os-card:hover),.os-grid :deep(.os-card[data-state=open]){border-color:var(--primary)}
.os-grid :deep(.os-card.selected){border-color:var(--primary);color:var(--primary);background:color-mix(in srgb,var(--primary) 9%,var(--card))}
.os-grid :deep(.os-card:focus-visible){outline:2px solid var(--ring);outline-offset:2px}.os-grid :deep(.termdesk-select-chevron){display:none}
.os-icon,.os-grid :deep(.system-icon){width:28px;height:28px}.os-grid :deep(.system-icon img){width:21px;height:21px}.windows{color:#0078d4}
.caption{display:flex;align-items:center;justify-content:center;gap:5px;max-width:100%;font-weight:550}.caption span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.caption svg{flex:none;width:14px;height:14px}
.os-grid.compact{grid-template-columns:repeat(3,minmax(0,1fr));gap:7px}
@media(max-width:580px){.os-grid.compact{grid-template-columns:repeat(2,minmax(0,1fr))}}
.compact :deep(.os-card.input){position:relative;align-items:stretch;justify-content:start;gap:2px;min-height:76px;padding:8px;border-radius:8px}
.compact .os-icon,.compact :deep(.system-icon){width:18px;height:18px;margin-bottom:3px}.compact :deep(.system-icon img){width:15px;height:15px}
.compact .selection-check{position:absolute;right:8px;top:8px;width:15px;height:15px;padding:2px;border-radius:50%;color:var(--primary-foreground);background:var(--primary);stroke-width:3}
.family-name,.image-version span{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.family-name{font-size:13px;font-weight:600;line-height:17px}
.image-version{display:flex;align-items:center;justify-content:space-between;gap:3px;color:var(--muted-foreground);font:11px/16px ui-monospace,Menlo,monospace}.image-version svg{width:12px;height:12px;flex:none}.selected .image-version{color:var(--foreground)}
</style>
