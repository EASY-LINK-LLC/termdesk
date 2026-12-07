<script setup lang="ts">
import type { FirewallRow } from '../../../../shared/firewallRows'
defineProps<{ rows: FirewallRow[]; label: string; hideDirection?: boolean }>()
</script>

<template>
  <div class="fw-table-scroll">
    <table :aria-label="label">
      <thead><tr><th v-if="!hideDirection" scope="col">方向</th><th scope="col">策略</th><th scope="col">协议</th><th scope="col">端口</th><th scope="col">{{rows.every(r=>r.direction==='out')?'目标':rows.some(r=>r.direction==='out')?'来源 / 目标':'来源'}}</th><th v-if="$slots.action" scope="col">操作</th></tr></thead>
      <tbody>
        <tr v-for="(row, index) in rows" :key="index">
          <td v-if="!hideDirection">{{ row.direction==='out'?'出站':row.direction==='forward'?'转发':'入站' }}</td><td>{{ row.policy }}</td><td>{{ row.protocol }}</td>
          <td>{{ row.ports }}<small v-if="row.detail">{{ row.detail }}</small></td>
          <td>{{ row.source }}</td><td v-if="$slots.action"><slot name="action" :index="index"/></td>
        </tr>
      </tbody>
    </table>
  </div>
</template>

<style scoped>
.fw-table-scroll { min-width: 0; max-width: 100%; max-height: 18rem; overflow: auto; border: 1px solid var(--border); border-radius: 8px; }
table { width: 100%; border-collapse: separate; border-spacing: 0; font-size: 12px; text-align: left; font-variant-numeric: tabular-nums; }
th, td { padding: 7px 9px; vertical-align: top; white-space: nowrap; }
th { position: sticky; top: 0; z-index: 1; background: var(--card); color: var(--muted-foreground); font-weight: 500; }
td { border-top: 1px solid var(--border); }
td small { display: block; max-width: 18em; margin-top: 2px; white-space: normal; overflow-wrap: anywhere; color: var(--muted-foreground); }
</style>
