<script setup lang="ts">
import {
  Braces, ChevronDown, ChevronRight, CodeXml, Database, Layers, Plus, Search, Send, Table2,
} from '@lucide/vue'
import Button from './ui/Button.vue'

const titles = { database: '数据库', api: 'API 调试' }
defineProps<{ page: keyof typeof titles }>()

const columns = [
  ['id', 'bigint'], ['order_no', 'varchar(32)'], ['customer', 'varchar(64)'],
  ['amount', 'decimal(10,2)'], ['status', 'varchar(16)'], ['created_at', 'datetime'],
]
const orders = [
  ['1', 'ORD-1001', '客户 A', '1,280.00', '已支付', '2026-09-16 09:30:00'],
  ['2', 'ORD-1002', '客户 B', '860.00', '待支付', '2026-09-16 10:15:00'],
  ['3', 'ORD-1003', '客户 C', '320.00', '已支付', '2026-09-16 11:42:00'],
]
</script>

<template>
  <section class="preview" :aria-label="titles[page]">
    <header>
      <h1>{{ titles[page] }}</h1><small>仅供预览</small>
      <Button v-if="page === 'database'" disabled variant="primary"><Plus/>新建连接</Button>
      <Button v-if="page === 'api'" disabled><Plus/>新建请求</Button>
    </header>

    <div v-if="page === 'database'" class="panel database">
      <div class="connections">
        <label class="field"><Search/><input disabled placeholder="搜索连接" aria-label="搜索连接"></label>
        <h2>数据库连接</h2>
        <div class="engine"><ChevronDown/><Database/>MySQL</div>
        <div class="schema"><ChevronDown/><Database/>shop</div>
        <div v-for="name in ['orders', 'customers', 'products']" :key="name" class="relation" :class="{ chosen: name === 'orders' }">
          <Table2/>{{ name }}
        </div>
        <div class="engine"><ChevronRight/><Database/>PostgreSQL</div>
        <div class="engine"><ChevronRight/><Layers/>Redis</div>
      </div>
      <div class="data">
        <div class="strip"><span><CodeXml/>查询</span><span class="current"><Table2/>orders</span></div>
        <div class="filters">
          <label class="field">WHERE<input disabled placeholder="筛选条件" aria-label="筛选条件"></label>
          <label class="field">ORDER BY<input disabled placeholder="排序字段" aria-label="排序字段"></label>
          <Button disabled>筛选</Button>
        </div>
        <div class="table-wrap">
          <table aria-label="shop.orders 示例数据">
            <thead><tr><th v-for="[name, type] in columns" :key="name">{{ name }}<small>{{ type }}</small></th></tr></thead>
            <tbody><tr v-for="row in orders" :key="row[0]"><td v-for="(value, i) in row" :key="i">{{ value }}</td></tr></tbody>
          </table>
        </div>
        <footer>shop.orders · 示例数据 · {{ orders.length }} 行</footer>
      </div>
    </div>

    <div v-else class="panel api">
      <div class="strip"><span class="current"><b>GET</b>未命名请求</span></div>
      <div class="request">
        <label class="field"><b>GET</b><ChevronDown/><input disabled placeholder="输入请求 URL 或粘贴 cURL" aria-label="请求地址"></label>
        <Button disabled variant="primary"><Send/>发送</Button>
      </div>
      <div class="split">
        <div>
          <div class="strip"><span class="current">参数</span><span>请求头</span><span>请求体</span><span>授权</span></div>
          <table aria-label="请求参数">
            <thead><tr><th>键</th><th>值</th></tr></thead>
            <tbody><tr><td><input disabled placeholder="参数名" aria-label="参数名"></td><td><input disabled placeholder="参数值" aria-label="参数值"></td></tr></tbody>
          </table>
        </div>
        <div class="response">
          <h2 class="strip">响应</h2>
          <div class="empty"><Braces/>等待发送请求</div>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.preview {
  flex: 1; overflow: auto; container-type: inline-size; padding: 18px 22px 22px;
  display: flex; flex-direction: column; gap: 16px; font-size: 13px;
  --secondary: color-mix(in srgb, var(--foreground) 32%, var(--muted-foreground));
}
header, .strip, .strip span, .request, .filters, .field, .connections div {
  display: flex; align-items: center; gap: 8px;
}
header { min-height: 36px; gap: 12px }
h1 { font-size: 20px; font-weight: 600 }
h2 { font-size: 13px; font-weight: 600 }
header small { color: var(--secondary); background: var(--control-background); padding: 2px 8px; border-radius: 6px }
header .button { margin-left: auto }
.preview .button { height: 34px; opacity: .65 }
.panel { flex: 1 0 auto; background: var(--card); border: 1px solid var(--border); border-radius: 12px; overflow: hidden }
.panel svg { width: 16px; height: 16px }
.strip { height: 46px; padding: 0 16px; gap: 20px; border-bottom: 1px solid var(--border) }
.strip span { height: 100%; color: var(--secondary) }
.strip .current { color: var(--primary); font-weight: 600; box-shadow: inset 0 -2px var(--primary) }
.filters, .request { padding: 14px 16px }
.field { flex: 1; min-width: 0; height: 34px; padding: 0 10px; border: 1px solid var(--border); border-radius: 7px; color: var(--secondary); font-size: 12px; white-space: nowrap }
input:disabled { min-width: 0; width: 100%; border: none; background: transparent; padding: 0; opacity: 1 }
input::placeholder { color: var(--muted-foreground) }
.database, .split { display: grid; grid-template-columns: clamp(184px, 21%, 252px) minmax(0, 1fr) }
.connections { padding: 14px 12px; border-right: 1px solid var(--border) }
.connections h2 { margin: 20px 8px 8px; color: var(--secondary); font-size: 12px }
.connections div { padding: 7px 6px; border-radius: 6px }
.connections svg { color: var(--secondary) }
.engine { font-weight: 550; margin-top: 4px }
.engine svg + svg { color: var(--primary) }
.connections .schema { padding-left: 24px }
.connections .relation { padding-left: 48px }
.chosen, .chosen svg { color: var(--primary) }
.chosen { background: var(--primary-soft) }
.data, .api, .response { display: flex; flex-direction: column }
.table-wrap { overflow-x: auto }
table { border-collapse: collapse; width: 100%; white-space: nowrap; font-size: 12px; font-variant-numeric: tabular-nums }
th, td { text-align: left; padding: 9px 14px; border: 1px solid var(--border); border-left: 0 }
th { background: var(--control-background); font-weight: 600 }
th:last-child, td:last-child { border-right: 0 }
th small { display: block; font-weight: 400; color: var(--secondary); font-size: 11px }
footer { margin-top: auto; border-top: 1px solid var(--border); padding: 10px 16px; color: var(--secondary); font-size: 12px }
.request .field, .request .button { height: 38px; font-size: 13px }
.request input { border-left: 1px solid var(--border); padding-left: 12px }
b { color: color-mix(in srgb, var(--success) 78%, var(--foreground)) }
.split { flex: 1; grid-template-columns: repeat(2, minmax(0, 1fr)) }
.split table { table-layout: fixed }
.split th { border-top: 0 }
.response { border-left: 1px solid var(--border) }
.empty { flex: 1; min-height: 150px; display: grid; place-content: center; justify-items: center; gap: 12px; color: var(--secondary) }
.empty svg { width: 54px; height: 54px; padding: 13px; border-radius: 15px; color: var(--primary); background: var(--primary-soft) }
@container (max-width: 800px) {
  .database :is(th, td) { padding-inline: 7px }
  .database td:last-child { white-space: normal }
}
@container (max-width: 620px) {
  .database, .split { grid-template-columns: minmax(0, 1fr) }
  .connections { border-right: 0; border-bottom: 1px solid var(--border) }
  .response { border-left: 0 }
  .filters { flex-wrap: wrap }
  .filters .field { flex-basis: 150px }
}
</style>
