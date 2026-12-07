import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import { readFileSync } from 'node:fs'
const appVersion=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version as string
export default defineConfig({ root: 'src/renderer', define: { 'import.meta.env.VITE_APP_VERSION': JSON.stringify(appVersion) }, plugins: [vue()], server: { port: 5178, strictPort: true } })
