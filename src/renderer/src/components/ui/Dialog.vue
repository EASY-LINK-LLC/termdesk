<script setup lang="ts">
import {
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogOverlay,
  DialogPortal,
  DialogRoot,
  DialogTitle,
} from "reka-ui";
import { computed, ref, watch, onActivated, onDeactivated, onBeforeUnmount, type Component } from "vue";
import { X } from "@lucide/vue";
import ActionTip from "./ActionTip.vue";
import { securityState, securityPreview } from '../../security';
const props = defineProps<{
  open: boolean;
  title: string;
  titleIcon?: Component;
  eyebrow?: string;
  appearance?: 'credential' | 'signing' | 'recharge' | 'remote-key';
  description?: string;
  wide?: boolean;
  busy?: boolean;
  container?: HTMLElement;
}>();
const emit = defineEmits<{ "update:open": [value: boolean]; "open-auto-focus": [event: Event]; "close-auto-focus": [event: Event] }>();
const locked = computed(() => !securityPreview && securityState.locked);
// Portaled dialogs must follow their owning page when KeepAlive parks it.
const pageActive = ref(true);
onActivated(() => { pageActive.value = true; });
onDeactivated(() => { pageActive.value = false; });
const visible = computed(() => props.open && !locked.value && pageActive.value);
const scrolling = ref(false);
let previousFocus: HTMLElement | null = null;
let scrollTimer: ReturnType<typeof setTimeout> | undefined;
function hideScrollbar() {
  clearTimeout(scrollTimer);
  scrolling.value = false;
}
function onScroll() {
  scrolling.value = true;
  clearTimeout(scrollTimer);
  scrollTimer = setTimeout(hideScrollbar, 800);
}
watch(visible, open => {
  hideScrollbar();
  if (open && props.container) previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
}, { immediate: true });
const header = ref<HTMLElement>();
function openAutoFocus(event: Event) {
  emit('open-auto-focus', event);
  if (event.defaultPrevented || !header.value) return;
  event.preventDefault();
  header.value.focus({ preventScroll: true });
}
function closeAutoFocus(event: Event) {
  if (locked.value) { event.preventDefault(); return; }
  emit('close-auto-focus', event);
  if (!props.container || event.defaultPrevented) return;
  event.preventDefault();
  const candidates = [previousFocus, props.container.querySelector<HTMLElement>('[role="grid"]'), ...props.container.querySelectorAll<HTMLElement>('button,input')];
  candidates.find(target => target?.isConnected && target.getClientRects().length && !target.matches(':disabled'))?.focus({ preventScroll: true });
}
onBeforeUnmount(hideScrollbar);
</script>
<template>
  <DialogRoot :open="visible" @update:open="!busy && !locked && $emit('update:open', $event)"
    ><DialogPortal :to="container"
      ><DialogOverlay class="dialog-overlay" :class="{ 'dialog-contained-overlay': container, 'credential-overlay': appearance === 'credential' }" /><DialogContent
        v-bind="description ? {} : { 'aria-describedby': undefined }"
        class="dialog-content"
        :class="{ wide, 'dialog-contained-content': container, 'credential-dialog': appearance === 'credential', 'signing-dialog': appearance === 'signing', 'recharge-dialog': appearance === 'recharge', 'remote-key-dialog': appearance === 'remote-key' }"
        @open-auto-focus="openAutoFocus"
        @close-auto-focus="closeAutoFocus"
 @pointer-down-outside="$event.preventDefault()"
 @escape-key-down="busy && $event.preventDefault()"
        ><header ref="header" class="dialog-header" tabindex="-1">
          <div>
            <slot name="before-title" />
            <span v-if="eyebrow" class="dialog-eyebrow">{{eyebrow}}</span>
            <DialogTitle class="dialog-title" :class="{ 'with-icon': titleIcon }"><component :is="titleIcon" v-if="titleIcon" aria-hidden="true" />{{ title }}</DialogTitle
            ><DialogDescription v-if="description" class="dialog-description">{{
              description
            }}</DialogDescription>
          </div>
          <ActionTip label="关闭弹窗">
            <DialogClose class="dialog-close" :disabled="busy" aria-label="关闭弹窗"><X aria-hidden="true" /></DialogClose>
          </ActionTip>
        </header>
        <div
          class="dialog-body"
          :class="{ 'is-scrolling': scrolling }"
          @scroll.passive="onScroll"
        >
          <slot />
        </div>
        <footer v-if="$slots.footer" class="dialog-footer">
          <slot name="footer" /></footer></DialogContent></DialogPortal
  ></DialogRoot>
</template>
<style scoped>
.dialog-header:focus { outline: none; box-shadow: none; }
.dialog-title.with-icon{display:flex;align-items:center;gap:12px}
.dialog-title.with-icon svg{width:26px;height:26px;color:var(--primary)}
.dialog-contained-overlay{position:absolute;inset:0;backdrop-filter:none;background:var(--overlay)}
.dialog-contained-content{position:absolute;width:min(500px,calc(100% - 40px));max-height:calc(100% - 40px);border:0;border-radius:20px;background:var(--dialog-background,var(--card));color:var(--dialog-foreground,var(--foreground));box-shadow:none;overflow:hidden}
.dialog-contained-content .dialog-header{padding:24px 28px;background:var(--dialog-header-background,var(--surface));border-bottom:0}
.dialog-contained-content .dialog-title{font-size:18px;font-weight:500}
.dialog-contained-content .dialog-close{color:var(--dialog-foreground,var(--foreground))}
.dialog-contained-content .dialog-body{padding:28px;font-size:14px;line-height:1.5;overflow-wrap:anywhere;white-space:pre-wrap}
@media(max-width:540px){.dialog-contained-content{width:calc(100% - 24px);max-height:calc(100% - 24px);border-radius:14px}.dialog-contained-content .dialog-header,.dialog-contained-content .dialog-body{padding:20px}}

.signing-dialog.dialog-contained-content {
  width:min(444px, calc(100% - 24px)); border:1px solid var(--border); border-radius:15px;
  box-shadow:0 16px 40px rgb(0 0 0 / 24%);
}
.signing-dialog .dialog-header { align-items:center; padding:22px 24px 0; background:transparent; }
.signing-dialog .dialog-title { font-size:20px; font-weight:650; }
.signing-dialog .dialog-title svg { width:36px; height:36px; padding:6px; border-radius:9px; background:var(--primary-soft); }
.signing-dialog .dialog-body { padding:16px 24px 0; white-space:normal; }
.signing-dialog .dialog-footer { display:flex; justify-content:flex-end; gap:8px; padding:13px 24px 15px; border-top:1px solid var(--border); }
.signing-dialog .dialog-footer :deep(.button) { min-height:34px; height:auto; padding-inline:15px; }

.dialog-content.remote-key-dialog{width:min(500px,calc(100vw - 32px));border-radius:16px}
.remote-key-dialog .dialog-header{height:68px;flex:none;align-items:center;padding:0 24px}
.remote-key-dialog .dialog-title{font-size:18px;font-weight:650}
.remote-key-dialog .dialog-close{display:grid;place-items:center;width:34px;height:34px;margin-right:-7px;padding:0}
.remote-key-dialog .dialog-close svg{width:18px;height:18px}
.remote-key-dialog .dialog-body{padding:6px 24px 22px}
.remote-key-dialog .dialog-footer{justify-content:flex-end;align-items:center;gap:10px;padding:16px 24px}
.remote-key-dialog .dialog-footer :deep(.button){height:37px;min-height:37px;padding:0 14px;gap:7px;border-radius:8px;font-size:13px;font-weight:500}
.remote-key-dialog .dialog-footer :deep(.button svg){width:16px;height:16px}
@media(max-width:452px){.remote-key-dialog :is(.dialog-header,.dialog-body,.dialog-footer){padding-inline:16px}}
@media(pointer:coarse){.remote-key-dialog .dialog-footer :deep(.button){min-height:44px}}

.credential-overlay {
  background: light-dark(rgb(96 108 126 / 38%), var(--overlay));
}
.credential-dialog {
  width: min(484px, calc(100vw - 32px));
  border: 1px solid light-dark(#afb4bc, var(--border));
  border-radius: 17px;
  background: linear-gradient(light-dark(#fff, var(--card)), light-dark(#fafbfc, var(--card)));
  color: light-dark(#202328, var(--foreground));
  box-shadow: 0 14px 30px rgb(27 38 56 / 22%);
}
.credential-dialog .dialog-header {
  position: relative;
  padding: 22px 20px 0 76px;
  min-height: 64px;
  background: transparent;
}
.credential-dialog .dialog-header > div { min-width: 0; }
.credential-dialog .dialog-title { font-size: 19px; line-height: 24px; }
.credential-dialog .dialog-title > svg {
  position: absolute;
  inset: 23px auto auto 24px;
  width: 40px;
  height: 40px;
  padding: 8px;
  border: 1px solid light-dark(#bdd3ef, var(--border));
  border-radius: 11px;
  color: light-dark(#2665ad, #90c0ff);
  background: light-dark(#e4efff, #253850);
}
.credential-dialog .dialog-description {
  margin: 2px 0 0;
  color: light-dark(#59626d, var(--muted-foreground));
  font: 12.5px/18px ui-monospace, Menlo, Consolas, monospace;
  overflow-wrap: anywhere;
}
.credential-dialog .dialog-close {
  display: grid;
  flex: none;
  place-items: center;
  width: 28px;
  height: 28px;
  margin-top: -7px;
  padding: 0;
  color: light-dark(#646c76, var(--muted-foreground));
  border-radius: 50%;
  background: radial-gradient(circle, var(--muted) 50%, transparent 52%);
}
.credential-dialog .dialog-close svg { width: 12px; height: 12px; stroke-width: 2; }
.credential-dialog .dialog-close:hover { background-color: var(--muted); }
.credential-dialog .dialog-body { padding: 20px 24px 0; }
.credential-dialog .dialog-footer { padding: 19px 24px 20px; border: 0; background: transparent; }
.credential-dialog .dialog-footer :deep(.button) { height: 32px; }
.credential-dialog .dialog-footer :deep(.button.primary) {
 min-width: 102px;
 height: 32px;
 padding: 0 12px;
 background: linear-gradient(#1878ee, #0564d7);
 border-color: #0663cc;
 color: #fff;
 font-size: 13px;
 font-weight: 600;
}
.credential-dialog .dialog-footer :deep(.button.primary:hover:not(:disabled)) { background: #055cbf; }
.credential-dialog .dialog-footer :deep(.button svg) { width: 15px; height: 15px; }

.recharge-dialog{width:min(530px,calc(100vw - 28px));border-radius:20px}
.recharge-dialog .dialog-header{position:relative;padding:24px 26px 16px;background:transparent}
.recharge-dialog .dialog-header>div{min-width:0;overflow-wrap:anywhere}
.recharge-dialog .dialog-title{font-size:25px;line-height:1.35;letter-spacing:-.5px}
.recharge-dialog .dialog-description{margin:5px 0 0;font-size:13px;line-height:1.5}
.recharge-dialog .dialog-close{position:absolute;right:24px;top:22px;width:28px;height:28px;border-radius:50%;background:var(--muted)}
.recharge-dialog .dialog-close svg{width:14px;height:14px}
.recharge-dialog .dialog-body{min-height:0;padding:0 26px 16px}
.recharge-dialog .dialog-footer{align-items:center;justify-content:space-between;flex-wrap:wrap;padding:14px 26px;background:transparent}
.recharge-dialog .dialog-footer :deep(.button){height:auto;min-height:34px}
@media(max-width:480px),(max-height:550px){
  .recharge-dialog .dialog-header{padding:15px 16px 10px}
  .recharge-dialog .dialog-close{top:13px;right:14px}
  .recharge-dialog .dialog-body{padding:0 16px 12px}
  .recharge-dialog .dialog-footer{padding:10px 16px}
}
</style>
