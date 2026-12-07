import { createApp } from 'vue'
import { createSkinTokens } from '../../../src/renderer/src/themeUi'
import '../../../src/renderer/src/styles.css'
import './styles.css'
import App from './App.vue'

// The prototype reuses palette tokens without importing persistent app preferences.
const root = document.documentElement
root.dataset.theme = 'dark'
root.dataset.skin = 'termius-dark'
for (const [key, value] of Object.entries(createSkinTokens({ id: 'termius-dark', name: 'Termius Dark', addressColor: '#d2549a', uiColor: '#8d91a5', colors: { background: '#141729', foreground: '#21b568' } }))) root.style.setProperty(`--${key}`, value)
createApp(App).mount('#app')
