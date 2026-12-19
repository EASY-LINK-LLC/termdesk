<script setup lang="ts">
import { computed } from 'vue'
import { credentialOption, isFidoReference, type CredentialMeta } from '../../../shared/vault'
import Select from './ui/Select.vue'

const props=defineProps<{ primary:string; items:CredentialMeta[]; disabled?:boolean }>()
const selected=defineModel<string[]>({required:true})
const options=computed(()=>{
  const primary=props.items.find(item=>item.id===props.primary)
  return props.items.filter(item=>isFidoReference(item.id) && item.id!==props.primary &&
    (primary?.remote ? item.remote && item.username===primary.username && item.fingerprint!==primary.fingerprint : !item.remote)
  ).map(credentialOption)
})
</script>

<template>
  <label v-if="isFidoReference(primary)">其他yubikey登录钥匙（可多选）
    <Select v-model:selected-values="selected" :options="options" :disabled="disabled" label="其他yubikey登录钥匙（可多选）" placeholder="选择其他 YubiKey"/>
  </label>
</template>
