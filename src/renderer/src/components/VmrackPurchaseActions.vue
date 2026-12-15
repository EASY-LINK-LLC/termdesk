<script setup lang="ts">
import {ShoppingCart} from '@lucide/vue'
import type {PurchaseKind} from '../../../shared/vmrackPurchase'
import type {ResourceSection} from '../../../shared/vmrackResources'
import Button from './ui/Button.vue'

defineProps<{section:ResourceSection}>()
defineEmits<{buy:[kind:PurchaseKind]}>()
const actions:Partial<Record<ResourceSection,PurchaseKind[]>>={
  vps:['vps'],metal:['metal','ip'],disk:['disk']
}
const labels:Record<PurchaseKind,string>={vps:'购买云服务器',metal:'购买裸金属',disk:'购买云硬盘',snapshot:'创建快照',backup:'创建备份',ip:'购买公网 IP',ipChange:'更换公网 IP',traffic:'购买流量包'}
</script>
<template>
  <Button v-for="(kind,i) in actions[section]" :key="kind" :variant="i===0?'primary':'outline'" size="sm" @click="$emit('buy',kind)"><ShoppingCart v-if="i===0" aria-hidden="true"/>{{labels[kind]}}</Button>
</template>
