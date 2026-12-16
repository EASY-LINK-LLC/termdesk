import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'
const appVersion=JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8')).version as string

export default defineConfig(({command})=>{
  const dev=command==='serve'&&process.env.npm_lifecycle_event==='dev'
  const define={__VMRACK_DEV__:JSON.stringify(dev)}
  return {
    main: { define, plugins: [externalizeDepsPlugin()] },
    preload: {
      plugins: [externalizeDepsPlugin()],
      build: { rollupOptions: { output: { format: 'cjs', entryFileNames: '[name].cjs' } } }
    },
    renderer: {
      build: { license: { fileName: 'licenses/renderer.md' } },
      define: { ...define, 'import.meta.env.VITE_APP_VERSION': JSON.stringify(appVersion) },
      resolve: { alias: { '@renderer': resolve('src/renderer'), '@shared': resolve('src/shared') } },
      plugins: [vue()]
    }
  }
})
