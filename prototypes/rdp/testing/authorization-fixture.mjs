// Resolve Vue through the same Vite module graph as the production component.
export { createApp, h, ref } from 'vue'
export { default as VaultManager } from '../../../src/renderer/src/components/VaultManager.vue'
export { securityState } from '../../../src/renderer/src/security'
export { default as View } from '../../../src/renderer/src/components/RdpConnectionView.vue'
export { default as KeyPrompt } from '../../../src/renderer/src/components/YubiKeyPrompt.vue'
