<script setup lang="ts">
import {computed} from 'vue'
import VmrackVpsAddresses from './VmrackVpsAddresses.vue'

const props=defineProps<{value?:string;query:string}>()
const server=computed(()=>{
  const [address='',...additionalAddresses]=props.value?.split(',').map(ip=>ip.trim()).filter(Boolean)??[]
  return {address,additionalAddresses}
})
</script>
<template>
  <VmrackVpsAddresses :server="server" :query="query" empty="—"/>
</template>
