<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { ArrowDown, ArrowUp, Pause, Play, RotateCw } from '@lucide/vue'
import Button from '../ui/Button.vue'
import Select from '../ui/Select.vue'
import { read, errorText } from './client'
import { size } from '../../../../shared/capacity'
import { appendSample, historySeconds, measurements, type Snapshot } from '../../../../shared/machinePerformance'
import PerformanceGraph from './PerformanceGraph.vue'
import Disk from './Disk.vue'

const props = defineProps<{ session:string; host:string; visible:boolean; team?:boolean }>()
const emit = defineEmits<{directory:[path:string]; file:[path:string]}>()
const samples = shallowRef<Snapshot[]>([])
// Keep the disk browser mounted across pauses. The session owns sampling.
const disks = shallowRef<Snapshot['disks']>()
const latest = computed(() => samples.value.at(-1))
const selected = ref('')
const interfaces = computed(() => latest.value?.network.interfaces ?? [])
const options = computed(() => interfaces.value.map(nic => ({ value:nic.name, label:nic.name })))
const nic = computed(() => {
  const available = interfaces.value
  return available.find(n => n.name === selected.value)?.name
    ?? available.find(n => n.name === latest.value?.network.defaultName)?.name
    ?? available.find(n => n.name !== 'lo')?.name ?? available[0]?.name ?? ''
})
const points = computed(() => measurements(samples.value, nic.value))
const live = computed(() => points.value.at(-1))
const paused = ref(false)
const error = ref('')
const pageVisible = ref(!document.hidden)
const retry = ref(0)
const status = computed(() => error.value ? '读取失败' : paused.value ? '已暂停' : !live.value || live.value.cpu === undefined ? '采样中' : '实时')
const control = computed(() => error.value ? '重试' : paused.value ? '继续采样' : '暂停采样')
const percent = (n?:number) => n === undefined ? '—' : n.toFixed(1) + '%'
const speed = (n?:number) => n === undefined ? '—' : size(n) + '/s'

function visibilityChanged() { pageVisible.value = !document.hidden }
document.addEventListener('visibilitychange', visibilityChanged)
onBeforeUnmount(() => document.removeEventListener('visibilitychange', visibilityChanged))

watch([() => props.visible && pageVisible.value, paused, retry], ([visible, stopped], _, cleanup) => {
  if (!visible || stopped) return
  let cancelled = false
  let timer: ReturnType<typeof setTimeout>
  cleanup(() => { cancelled = true; clearTimeout(timer) })
  error.value = ''
  samples.value = []
  async function poll() {
    const start = performance.now()
    try {
      const next = props.team
        ? await window.termdesk!.team!.performance(props.session)
        : await read(props.session, 'performance')
      if (cancelled) return
      samples.value = appendSample(error.value ? [] : samples.value, next)
      disks.value = next.disks
      error.value = ''
      timer = setTimeout(poll, Math.max(250, 2000 - (performance.now() - start)))
    } catch (e) {
      if (cancelled) return
      error.value = errorText(e)
      // Retry transient failures without overlapping the next sample.
      if (!props.team) timer = setTimeout(poll, 5000)
    }
  }
  void poll()
}, { immediate:true })
</script>

<template>
  <section class="ops-panel performance" aria-label="机器性能">
    <header>
      <div class="identity">
        <h2>机器性能</h2>
        <p :title="host">{{ host }}</p>
      </div>
      <span class="status" :class="{ running:!paused && !error }" role="status">{{ status }}</span>
      <Button variant="ghost" size="icon-sm" :aria-label="control" :title="control"
        @click="error ? retry++ : paused = !paused">
        <RotateCw v-if="error"/><Play v-else-if="paused"/><Pause v-else/>
      </Button>
    </header>
    <p v-if="error" class="op-error" role="alert">{{ error }}</p>
    <div class="section-heading"><h3>资源使用率</h3><span>最近 {{ historySeconds }} 秒</span></div>
    <div class="resources">
      <div class="metric">
        <div class="label"><strong>CPU</strong><span>{{ latest ? latest.cpu.cores + ' 核' : '—' }}</span></div>
        <b>{{ percent(live?.cpu) }}</b>
        <PerformanceGraph :points="points" :series="['cpu']"/>
      </div>
      <div class="metric">
        <div class="label"><strong>内存</strong><span>{{ latest ? size(latest.memory.used) + ' / ' + size(latest.memory.total) : '—' }}</span></div>
        <b>{{ percent(live?.memory) }}</b>
        <PerformanceGraph :points="points" :series="['memory']"/>
      </div>
    </div>
    <div class="section-heading">
      <h3>网络流量</h3>
      <Select v-if="options.length > 1" class="nic" wide-menu :model-value="nic" :options="options" label="选择网卡" @update:model-value="selected=$event"/>
      <span v-else>{{ nic || '—' }}</span>
    </div>
    <div class="metric network">
      <div class="rates">
        <div><span><ArrowDown/>接收</span><b>{{ speed(live?.received) }}</b></div>
        <div><span><ArrowUp/>发送</span><b>{{ speed(live?.sent) }}</b></div>
      </div>
      <PerformanceGraph :points="points" :series="['received','sent']"/>
    </div>
    <div class="section-heading"><h3>磁盘使用率</h3></div>
    <Disk v-if="disks" :session="session" :visible="visible && pageVisible" :live-mounts="disks" :summary-only="team"
      @directory="emit('directory',$event)" @file="emit('file',$event)"/>
    <span v-else>—</span>
  </section>
</template>

<style scoped>
.performance {
  --blue:#63b5ff; --teal:#45d6b3;
  --secondary:color-mix(in srgb,var(--foreground) 68%,var(--toolbar-background));
  font-variant-numeric:tabular-nums;
  color:var(--foreground);
}
:root[data-theme=light] .performance { --blue:#0864ad; --teal:#00725f }
header,.section-heading,.label,.rates span,.status { display:flex; align-items:center; gap:6px }
header { gap:10px }
.identity { flex:1; min-width:0 }
h2 { font-size:16px; font-weight:600; line-height:1.35 }
.identity p,span { color:var(--secondary); font-size:12px }
.identity p,.label strong { overflow:hidden; white-space:nowrap; text-overflow:ellipsis }
.status::before { content:""; width:7px; height:7px; border-radius:50%; background:currentColor }
.running::before { background:var(--teal) }
.performance header .button.ghost { color:var(--foreground); background:var(--toolbar-control-background); border-radius:50% }
header svg,.rates svg { width:15px; height:15px; stroke-width:2 }
.section-heading,.label { justify-content:space-between }
.section-heading { margin:19px 0 8px; min-height:22px }
.section-heading h3 { margin:0; font-weight:600; color:var(--foreground); white-space:nowrap }
.resources,.rates { display:grid; gap:10px; grid-template-columns:repeat(2,minmax(0,1fr)) }
.metric { min-width:0; padding:12px; border-radius:10px; background:var(--toolbar-control-background); border:1px solid var(--toolbar-divider) }
.label strong { font-size:13px; font-weight:550 }
.label span { text-align:right }
.resources b { display:block; margin-top:3px; font-size:24px; font-weight:550; letter-spacing:-.025em; line-height:1.25 }
.section-heading :deep(.nic.input) { width:auto; min-height:24px; height:24px; max-width:60%; font-size:12px; padding:0 6px; border:none; background:transparent; color:var(--secondary) }
.rates svg { color:var(--blue) }
.rates div + div svg { color:var(--teal) }
.rates b { font-weight:550; font-size:clamp(13px,4.6cqi,18px); overflow-wrap:anywhere }
.network .graph { height:80px }
@container (max-width:400px) {
  .resources { grid-template-columns:1fr }
  .metric { padding:10px }
  .resources .graph { height:44px }
  .network .graph { height:60px }
  .section-heading { margin-top:14px }
}
</style>
