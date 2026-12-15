<script setup lang="ts">
import { computed, ref, useId, watch, type Component } from 'vue'
import { Check, ChevronRight } from '@lucide/vue'
import { securityState, securityPreview } from '../../security'
import { rdpPortal } from '../../../../../prototypes/rdp/renderer/controlsWindow'
import {
  DropdownMenuRoot, DropdownMenuTrigger, DropdownMenuPortal, DropdownMenuContent,
  DropdownMenuItem, DropdownMenuCheckboxItem, DropdownMenuSeparator, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent,
  ContextMenuRoot, ContextMenuTrigger, ContextMenuPortal, ContextMenuContent,
  ContextMenuItem, ContextMenuCheckboxItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubTrigger, ContextMenuSubContent,
} from 'reka-ui'
// A parent opens one submenu level; its children are selectable leaf actions.
interface MenuItem { id: string; label: string; description?: string; icon?: Component; disabled?: boolean; reason?: string; checked?: boolean; danger?: boolean; separatorBefore?: boolean; shortcut?: string; children?: MenuItem[] }
const props=withDefaults(defineProps<{ items: MenuItem[]; context?: boolean; appearance?: 'default'|'tabs'|'hosts'|'files'; align?: 'start'|'center'|'end' }>(), { context: false, appearance: 'default', align: 'end' })
const emit=defineEmits<{ select: [id: string]; openChange: [open: boolean]; closeAutoFocus: [event: Event]; interactOutside: [event: Event] }>()
const contextOpen=ref(false),dropdownOpen=ref(false)
const locked=computed(()=>!securityPreview&&securityState.locked)
const menuOwner=useId()
const menuClasses=computed(()=>({'termdesk-tab-menu':props.appearance==='tabs','termdesk-host-menu':props.appearance==='hosts','termdesk-files-menu':props.appearance==='files','termdesk-dropdown-menu':!props.context}))
watch(contextOpen,open=>emit('openChange',open),{flush:'sync'})
// A click outside the shaped Windows menu may land in the native child
// without a DOM pointer event. Close on focus leaving the owned window.
watch(contextOpen,(open,_,cleanup)=>{
  const popup=rdpPortal.value?.ownerDocument.defaultView
  if(!open||!popup||props.appearance!=='tabs')return
  const outside=(event:Event)=>{emit('interactOutside',event);contextOpen.value=false}
  popup.addEventListener('blur',outside)
  cleanup(()=>popup.removeEventListener('blur',outside))
})
watch(dropdownOpen,open=>emit('openChange',open),{flush:'sync'})
watch(locked,value=>{if(value){contextOpen.value=false;dropdownOpen.value=false}},{flush:'sync'})
function closeAutoFocus(event:Event){if(locked.value){event.preventDefault();return}emit('closeAutoFocus',event)}
function onContextKey(event:KeyboardEvent){
  if(locked.value||event.defaultPrevented||!(event.key==='ContextMenu'||event.shiftKey&&event.key==='F10'))return
  if((event.target as HTMLElement)?.closest('input,textarea,[contenteditable="true"]'))return
  event.preventDefault();event.stopPropagation();contextOpen.value=true
}
function interactOutside(event:Event){
  const target=(event as CustomEvent<{originalEvent?:Event}>).detail?.originalEvent?.target||event.target
  if(target instanceof Element&&target.closest('[data-menu-owner]')?.getAttribute('data-menu-owner')===menuOwner)return
  emit('interactOutside',event)
}
</script>
<template>
  <ContextMenuRoot v-if="context" v-model:open="contextOpen">
    <ContextMenuTrigger as-child :disabled="locked" @keydown="onContextKey"><slot /></ContextMenuTrigger>
    <ContextMenuPortal><ContextMenuContent class="termdesk-action-menu" :class="menuClasses" :data-menu-owner="menuOwner" :avoid-collisions="true" :collision-padding="8" @close-auto-focus="closeAutoFocus" @interact-outside="interactOutside">
      <template v-for="item in items" :key="item.id">
        <ContextMenuSeparator v-if="item.separatorBefore" class="action-menu-separator" />
        <ContextMenuSub v-if="item.children?.length">
          <ContextMenuSubTrigger :disabled="item.disabled" class="action-menu-item" :class="{danger:item.danger}" :title="item.disabled?item.reason:item.label"><Check v-if="item.checked!==undefined" :style="{visibility:item.checked?'visible':'hidden'}" aria-hidden="true"/><component v-if="item.icon" :is="item.icon" aria-hidden="true"/><span v-else-if="item.checked===undefined" class="action-menu-spacer"/><span class="action-menu-label">{{item.label}}</span><kbd v-if="item.shortcut" class="action-menu-shortcut" aria-hidden="true">{{item.shortcut}}</kbd><ChevronRight class="action-menu-chevron" aria-hidden="true"/></ContextMenuSubTrigger>
          <ContextMenuPortal><ContextMenuSubContent class="termdesk-action-menu" :class="menuClasses" :data-menu-owner="menuOwner" :side-offset="6" :align-offset="-6" :avoid-collisions="true" :collision-padding="8">
            <template v-for="child in item.children" :key="child.id">
              <ContextMenuSeparator v-if="child.separatorBefore" class="action-menu-separator"/>
              <ContextMenuCheckboxItem v-if="child.checked!==undefined" :model-value="child.checked" :disabled="child.disabled" class="action-menu-item" :class="{danger:child.danger}" :title="child.disabled?child.reason:child.label" @select="emit('select',child.id)"><Check :style="{visibility:child.checked?'visible':'hidden'}" aria-hidden="true"/><component v-if="child.icon" :is="child.icon" aria-hidden="true"/><span class="action-menu-label">{{child.label}}</span><kbd v-if="child.shortcut" class="action-menu-shortcut" aria-hidden="true">{{child.shortcut}}</kbd></ContextMenuCheckboxItem>
              <ContextMenuItem v-else :disabled="child.disabled" class="action-menu-item" :class="{danger:child.danger}" :title="child.disabled?child.reason:child.label" @select="emit('select',child.id)"><component v-if="child.icon" :is="child.icon" aria-hidden="true"/><span v-else class="action-menu-spacer"/><span class="action-menu-label">{{child.label}}</span><kbd v-if="child.shortcut" class="action-menu-shortcut" aria-hidden="true">{{child.shortcut}}</kbd></ContextMenuItem>
            </template>
          </ContextMenuSubContent></ContextMenuPortal>
        </ContextMenuSub>
        <ContextMenuCheckboxItem v-else-if="item.checked !== undefined" :model-value="item.checked" :disabled="item.disabled" class="action-menu-item" :class="{danger:item.danger}" :title="item.disabled ? item.reason : undefined" @select="emit('select', item.id)"><Check :style="{visibility:item.checked?'visible':'hidden'}" aria-hidden="true" /><component v-if="item.icon" :is="item.icon" aria-hidden="true"/><span class="action-menu-label">{{item.label}}</span><kbd v-if="item.shortcut" class="action-menu-shortcut" aria-hidden="true">{{item.shortcut}}</kbd></ContextMenuCheckboxItem>
        <ContextMenuItem v-else :disabled="item.disabled" class="action-menu-item" :class="{danger:item.danger}" :title="item.disabled ? item.reason : item.description" @select="emit('select', item.id)"><component v-if="item.icon" :is="item.icon" aria-hidden="true"/><span v-else class="action-menu-spacer" /><span class="action-menu-label">{{item.label}}<small v-if="item.description" class="action-menu-description">{{item.description}}</small></span><kbd v-if="item.shortcut" class="action-menu-shortcut" aria-hidden="true">{{item.shortcut}}</kbd></ContextMenuItem>
      </template>
    </ContextMenuContent></ContextMenuPortal>
  </ContextMenuRoot>
  <DropdownMenuRoot v-else v-model:open="dropdownOpen">
    <DropdownMenuTrigger as-child :disabled="locked"><slot /></DropdownMenuTrigger>
    <DropdownMenuPortal><DropdownMenuContent class="termdesk-action-menu" :class="menuClasses" :data-menu-owner="menuOwner" :align="align" :side-offset="6" :avoid-collisions="true" :collision-padding="8" @close-auto-focus="closeAutoFocus" @interact-outside="interactOutside">
      <template v-for="item in items" :key="item.id">
        <DropdownMenuSeparator v-if="item.separatorBefore" class="action-menu-separator" />
        <DropdownMenuSub v-if="item.children?.length">
          <DropdownMenuSubTrigger :disabled="item.disabled" class="action-menu-item" :class="{danger:item.danger}" :title="item.disabled?item.reason:item.label"><Check v-if="item.checked!==undefined" :style="{visibility:item.checked?'visible':'hidden'}" aria-hidden="true"/><component v-if="item.icon" :is="item.icon" aria-hidden="true"/><span v-else-if="item.checked===undefined" class="action-menu-spacer"/><span class="action-menu-label">{{item.label}}</span><kbd v-if="item.shortcut" class="action-menu-shortcut" aria-hidden="true">{{item.shortcut}}</kbd><ChevronRight class="action-menu-chevron" aria-hidden="true"/></DropdownMenuSubTrigger>
          <DropdownMenuPortal><DropdownMenuSubContent class="termdesk-action-menu" :class="menuClasses" :data-menu-owner="menuOwner" :side-offset="6" :align-offset="-6" :avoid-collisions="true" :collision-padding="8">
            <template v-for="child in item.children" :key="child.id">
              <DropdownMenuSeparator v-if="child.separatorBefore" class="action-menu-separator"/>
              <DropdownMenuCheckboxItem v-if="child.checked!==undefined" :model-value="child.checked" :disabled="child.disabled" class="action-menu-item" :class="{danger:child.danger}" :title="child.disabled?child.reason:child.label" @select="emit('select',child.id)"><Check :style="{visibility:child.checked?'visible':'hidden'}" aria-hidden="true"/><component v-if="child.icon" :is="child.icon" aria-hidden="true"/><span class="action-menu-label">{{child.label}}</span><kbd v-if="child.shortcut" class="action-menu-shortcut" aria-hidden="true">{{child.shortcut}}</kbd></DropdownMenuCheckboxItem>
              <DropdownMenuItem v-else :disabled="child.disabled" class="action-menu-item" :class="{danger:child.danger}" :title="child.disabled?child.reason:child.label" @select="emit('select',child.id)"><component v-if="child.icon" :is="child.icon" aria-hidden="true"/><span v-else class="action-menu-spacer"/><span class="action-menu-label">{{child.label}}</span><kbd v-if="child.shortcut" class="action-menu-shortcut" aria-hidden="true">{{child.shortcut}}</kbd></DropdownMenuItem>
            </template>
          </DropdownMenuSubContent></DropdownMenuPortal>
        </DropdownMenuSub>
        <DropdownMenuCheckboxItem v-else-if="item.checked !== undefined" :model-value="item.checked" :disabled="item.disabled" class="action-menu-item" :class="{danger:item.danger}" :title="item.disabled ? item.reason : undefined" @select="emit('select', item.id)"><Check :style="{visibility:item.checked?'visible':'hidden'}" aria-hidden="true" /><component v-if="item.icon" :is="item.icon" aria-hidden="true"/><span class="action-menu-label">{{item.label}}</span><kbd v-if="item.shortcut" class="action-menu-shortcut" aria-hidden="true">{{item.shortcut}}</kbd></DropdownMenuCheckboxItem>
        <DropdownMenuItem v-else :disabled="item.disabled" class="action-menu-item" :class="{danger:item.danger}" :title="item.disabled ? item.reason : item.description" @select="emit('select', item.id)"><component v-if="item.icon" :is="item.icon" aria-hidden="true"/><span v-else class="action-menu-spacer" /><span class="action-menu-label">{{item.label}}<small v-if="item.description" class="action-menu-description">{{item.description}}</small></span><kbd v-if="item.shortcut" class="action-menu-shortcut" aria-hidden="true">{{item.shortcut}}</kbd></DropdownMenuItem>
      </template>
    </DropdownMenuContent></DropdownMenuPortal>
  </DropdownMenuRoot>
</template>
<style scoped>
:global(.termdesk-action-menu){position:relative;z-index:90;min-width:218px;max-width:calc(100vw - 16px);max-height:min(650px,calc(100vh - 24px));overflow:auto;overscroll-behavior:contain;padding:6px;border:1px solid var(--popover-border,var(--border));border-radius:12px;background:var(--popover,var(--card));color:var(--popover-foreground,var(--foreground));box-shadow:var(--popover-shadow,0 10px 34px color-mix(in srgb,var(--background) 65%,transparent));outline:none;font-size:13px}
.action-menu-item{display:flex;align-items:center;gap:8px;min-height:34px;padding:7px 10px 7px 6px;border-radius:6px;white-space:nowrap;cursor:pointer;outline:none;user-select:none}
.action-menu-item[data-highlighted]:not([data-disabled]){background:var(--menu-hover,var(--muted));color:var(--menu-hover-foreground,var(--popover-foreground,var(--foreground)))}
.action-menu-item[data-state="open"]:not([data-disabled]){background:var(--menu-hover,var(--muted));color:var(--menu-hover-foreground,var(--popover-foreground,var(--foreground)))}
.action-menu-item[data-disabled]{color:var(--muted-foreground);opacity:.45;cursor:not-allowed}
.action-menu-item.danger:not([data-disabled]){color:var(--destructive)}
.action-menu-item>svg,.action-menu-spacer{width:16px;height:16px;flex-shrink:0}
.action-menu-description{display:block;max-width:34ch;overflow:hidden;text-overflow:ellipsis;font-size:11px;line-height:16px;color:var(--muted-foreground)}
.action-menu-label{min-width:0;flex:1;overflow:hidden;text-overflow:ellipsis}
.action-menu-item>.action-menu-chevron{width:14px;height:14px;flex-shrink:0;margin-left:auto;color:inherit}
.action-menu-shortcut{flex-shrink:0;margin-left:auto;padding:1px 5px;border-radius:5px;background:var(--menu-adornment,var(--muted));color:var(--popover-foreground,var(--foreground));font-family:inherit;font-size:11px;font-weight:400;line-height:20px}
.action-menu-item[data-disabled] .action-menu-shortcut{color:inherit}
.action-menu-separator{height:1px;background:var(--menu-divider,var(--border));margin:5px 6px}
/* Keep descendant/state selectors inside :global() so Vue does not apply item styles to the menu root. */
:global(.termdesk-action-menu.termdesk-tab-menu){min-width:225px;padding:6px;border-radius:12px}
:global(.termdesk-tab-menu .action-menu-item){min-height:40px;padding:9px 12px;gap:12px;border-radius:7px;font-size:13px;font-weight:400;line-height:20px;transition:background-color 150ms,color 150ms}
:global(.termdesk-tab-menu .action-menu-item>svg),:global(.termdesk-tab-menu .action-menu-spacer){width:18px;height:18px;flex-shrink:0}
:global(.termdesk-tab-menu .action-menu-item[data-highlighted]:not([data-disabled])){background:var(--menu-hover,var(--muted));color:var(--menu-hover-foreground,var(--popover-foreground,var(--foreground)))}
:global(.termdesk-tab-menu .action-menu-item.danger:not([data-disabled])){color:var(--destructive)}
:global(.termdesk-tab-menu .action-menu-item[data-highlighted].danger:not([data-disabled])){background:color-mix(in srgb,var(--destructive) 12%,transparent);color:var(--destructive)}
:global(.termdesk-tab-menu .action-menu-item[data-disabled]){background:transparent;opacity:.45;cursor:not-allowed}
:global(.termdesk-tab-menu[data-state="open"]){animation:tab-menu-appear 120ms ease-out}
:global(.termdesk-action-menu.termdesk-host-menu){min-width:268px;max-width:min(360px,calc(100vw - 16px));padding:6px;border-radius:12px}
:global(.termdesk-host-menu .action-menu-item){min-height:40px;padding:9px 12px;gap:12px;border-radius:7px;font-size:13px;font-weight:400;line-height:20px;transition:background-color 150ms,color 150ms}
:global(.termdesk-host-menu .action-menu-item>svg),:global(.termdesk-host-menu .action-menu-spacer){width:18px;height:18px;flex-shrink:0;color:inherit}
:global(.termdesk-host-menu .action-menu-item>.action-menu-chevron){width:14px;height:14px}
:global(.termdesk-host-menu .action-menu-item[data-highlighted]:not([data-disabled])),:global(.termdesk-host-menu .action-menu-item[data-state="open"]:not([data-disabled])){background:var(--menu-hover,var(--muted));color:var(--menu-hover-foreground,var(--popover-foreground,var(--foreground)))}
:global(.termdesk-host-menu .action-menu-item.danger:not([data-disabled])){color:var(--destructive)}
:global(.termdesk-host-menu .action-menu-item[data-highlighted].danger:not([data-disabled])){background:color-mix(in srgb,var(--destructive) 12%,transparent);color:var(--destructive)}
:global(.termdesk-host-menu .action-menu-item[data-disabled]){background:transparent;opacity:.45;cursor:not-allowed}
:global(.termdesk-host-menu[data-state="open"]){animation:tab-menu-appear 120ms ease-out}
/* Button dropdowns share the Select typography; context menus retain their existing layout. */
:global(.termdesk-action-menu.termdesk-dropdown-menu){max-width:min(320px,calc(100vw - 16px));font-size:12px;font-weight:400;line-height:18px;color:var(--foreground)}
:global(.termdesk-dropdown-menu .action-menu-item){min-width:0;font-size:12px;font-weight:400;line-height:18px}
:global(.termdesk-dropdown-menu .action-menu-item[data-highlighted]:not(.danger):not([data-disabled])),:global(.termdesk-dropdown-menu .action-menu-item[data-state="open"]:not(.danger):not([data-disabled])){color:var(--popover-foreground,var(--foreground));background:var(--menu-hover,var(--muted))}
:global(.termdesk-dropdown-menu .action-menu-item>svg){color:var(--muted-foreground)}
:global(.termdesk-dropdown-menu .action-menu-item.danger>svg){color:inherit}
/* File actions share the same row feedback for pointer, keyboard and submenu focus. */
:global(.termdesk-action-menu.termdesk-files-menu){padding:6px;background:var(--sftp-surface,var(--popover,var(--card)));color:var(--sftp-foreground,var(--popover-foreground,var(--foreground)))}
:global(.termdesk-files-menu .action-menu-item){box-sizing:border-box;min-height:40px;padding:9px 12px;gap:12px;border-radius:8px;font-size:13px;font-weight:400;line-height:20px;box-shadow:none;transform:none;transition:none}
:global(.termdesk-action-menu.termdesk-files-menu .action-menu-item:is([data-highlighted],[data-state="open"],:active):not([data-disabled])){background:var(--menu-hover,var(--muted));color:var(--sftp-foreground,var(--popover-foreground,var(--foreground)));outline:none;box-shadow:none}
:global(.termdesk-files-menu .action-menu-item[data-state="checked"]:not([data-highlighted]):not(:active)){background:transparent}
:global(.termdesk-action-menu.termdesk-files-menu .action-menu-item.danger:not([data-disabled])){color:var(--destructive)}
:global(.termdesk-files-menu .action-menu-item[data-disabled]){background:transparent;opacity:.45;cursor:not-allowed}
:global(.termdesk-files-menu .action-menu-item>svg){color:inherit}
@keyframes tab-menu-appear{from{opacity:0}to{opacity:1}}
@media(max-width:540px){.action-menu-item,:global(.termdesk-tab-menu .action-menu-item),:global(.termdesk-host-menu .action-menu-item){min-height:44px}}
@media(prefers-reduced-motion:reduce){:global(.termdesk-tab-menu),:global(.termdesk-host-menu){animation:none!important}:global(.termdesk-tab-menu .action-menu-item),:global(.termdesk-host-menu .action-menu-item){transition:none}}
</style>
