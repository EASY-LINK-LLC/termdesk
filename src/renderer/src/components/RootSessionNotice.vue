<script setup lang="ts">
import { LockKeyhole } from '@lucide/vue'
</script>

<template>
  <div class="account-permission" role="status">
    <LockKeyhole aria-hidden="true"/>
    <div>
      <strong>需要当前终端具备 root 权限</strong>
      <p>请在当前终端执行 su 或 sudo -i，回到空白的 root 提示符。</p>
    </div>
  </div>
</template>

<style scoped>
.account-permission { display:flex; align-items:flex-start; gap:9px; padding:9px 10px; border:1px solid color-mix(in srgb,var(--warning) 23%,transparent); border-radius:8px; background:color-mix(in srgb,var(--warning) 8%,transparent); color:var(--muted-foreground); font-size:12px; line-height:1.6; }
.account-permission svg { flex:none; width:15px; height:15px; margin-top:3px; color:var(--warning); }
.account-permission strong { color:var(--foreground); }
.account-permission p { margin:0; }
</style>
