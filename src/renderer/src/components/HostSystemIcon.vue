<script setup lang="ts">
import { computed } from 'vue'
import { Server, Monitor, Usb } from '@lucide/vue'
import type { Host } from '../../../shared/model'
import { detectedHostSystem } from '../hostSystems'
import ubuntu from '../assets/systems/ubuntu.svg'
import debian from '../assets/systems/debian.svg'
import rocky from '../assets/systems/rockylinux.svg'
import alma from '../assets/systems/almalinux.svg'
import centos from '../assets/systems/centos.svg'
import linux from '../assets/systems/linux.svg'
const props = defineProps<{ host?: Pick<Host, 'address' | 'port' | 'protocol'>; tags?: string[] }>()
const systems = [
  { name: 'Ubuntu', key: 'ubuntu', icon: ubuntu, aliases: ['ubuntu'] },
  { name: 'Debian', key: 'debian', icon: debian, aliases: ['debian'] },
  { name: 'Rocky Linux', key: 'rocky', icon: rocky, aliases: ['rocky', 'rocky linux', 'rockylinux'] },
  { name: 'AlmaLinux', key: 'alma', icon: alma, aliases: ['alma', 'alma linux', 'almalinux'] },
  { name: 'CentOS', key: 'centos', icon: centos, aliases: ['centos', 'centos stream'] },
  { name: 'Linux', key: 'linux', icon: linux, aliases: ['linux'] }
]
const system = computed(() => {
  const detected = detectedHostSystem(props.host)
  return detected ? systems.find(system => system.key === detected) : systems.find(system => props.tags?.some(tag => system.aliases.includes(tag.trim().toLowerCase())))
})
</script>
<template>
  <span class="system-icon" :class="system?.key || 'unknown'" :title="host?.protocol==='serial'?'串口':host?.protocol==='rdp'?'远程桌面':system?.name || '未识别系统'" role="img" :aria-label="host?.protocol==='serial'?'串口':host?.protocol==='rdp'?'远程桌面':system?.name || '未识别系统'">
    <Usb v-if="host?.protocol==='serial'" aria-hidden="true"/><Monitor v-else-if="host?.protocol==='rdp'" aria-label="RDP"/><img v-else-if="system" :src="system.icon" alt="" aria-hidden="true"/><Server v-else aria-hidden="true"/>
  </span>
</template>
