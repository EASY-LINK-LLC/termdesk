import { ref, watch } from 'vue'
import type { HostSystemSnapshot } from '../../shared/hostSystems'
import { hostSystemKey, isHostSystemId, type HostSystemId } from '../../shared/hostSystem'
import { securityState } from './security'

const systems = ref<Record<string, HostSystemId>>({})
let clients = 0, lifecycle = 0, revision = -1, request = 0
let stopListening = () => {}, stopWatching = () => {}

function applySnapshot(value: HostSystemSnapshot) {
  if (!value || !Number.isSafeInteger(value.revision) || value.revision < 0 || value.revision < revision || !value.systems || typeof value.systems !== 'object' || Array.isArray(value.systems)) return
  const entries = Object.entries(value.systems)
  if (entries.length > 10000 || entries.some(([key, system]) => !key || key.length > 1024 || !isHostSystemId(system))) return
  revision = value.revision
  systems.value = Object.fromEntries(entries)
}

export function detectedHostSystem(host: { address: string; port: number } | undefined): HostSystemId | undefined {
  return host ? systems.value[hostSystemKey(host)] : undefined
}

async function refresh() {
  const api = window.termdesk?.hostSystems
  if (!clients || securityState.locked || !api?.list) return
  const activeLifecycle = lifecycle, activeRequest = ++request
  try {
    const value = await api.list()
    if (clients && activeLifecycle === lifecycle && activeRequest === request && !securityState.locked) applySnapshot(value)
  } catch { /* System metadata is optional; keep the last known icon on a read failure. */ }
}

function stopAll() {
  lifecycle++; request++
  stopListening(); stopWatching()
  stopListening = () => {}; stopWatching = () => {}
  clients = 0; revision = -1; systems.value = {}
}

export function startHostSystems(): () => void {
  clients++
  if (clients === 1) {
    lifecycle++; revision = -1
    const api = window.termdesk?.hostSystems, activeLifecycle = lifecycle
    if (api?.list && api.onChange) {
      stopListening = api.onChange(value => {
        if (activeLifecycle === lifecycle && clients && !securityState.locked) applySnapshot(value)
      })
      stopWatching = watch(() => securityState.locked, locked => {
        request++
        if (!locked) void refresh()
      }, { flush: 'sync' })
      void refresh()
    }
  }
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    if (--clients <= 0) stopAll()
  }
}

if (import.meta.hot) import.meta.hot.dispose(stopAll)
