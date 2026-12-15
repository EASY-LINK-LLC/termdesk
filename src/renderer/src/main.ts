import { createApp, h } from 'vue'
import { ConfigProvider } from 'reka-ui'
import { rdpPortal } from '../../../prototypes/rdp/renderer/controlsWindow'
import App from './App.vue'
import SecurityGate from './components/SecurityGate.vue'
import { platform, windowsTitleBarOverlay } from './platform'
import './styles.css'
const root=document.documentElement
root.dataset.platform=platform
root.dataset.windowControlsOverlay=String(windowsTitleBarOverlay)
let stopWindowGeometry:(()=>void)|undefined
if(windowsTitleBarOverlay){
 root.dataset.windowFullscreen='false'
 stopWindowGeometry=window.termdesk?.window?.onGeometry(state=>{root.dataset.windowFullscreen=String(state.fullscreen)})
}
if(import.meta.hot)import.meta.hot.dispose(()=>stopWindowGeometry?.())
createApp({ render: () => h(SecurityGate, null, {
  default: () => h(ConfigProvider, { teleportTo: rdpPortal.value }, { default: () => h(App) })
}) }).mount('#app')
