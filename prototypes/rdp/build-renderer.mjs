import { build } from 'vite'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath } from 'node:url'
import { resolve } from 'node:path'
export async function buildRenderer() {
  const root = fileURLToPath(new URL('./renderer', import.meta.url))
  await build({ configFile: false, root, base: './', plugins: [vue()], resolve: { alias: { '@renderer': resolve(root, '../../../src/renderer'), '@shared': resolve(root, '../../../src/shared') } }, build: { outDir: resolve(root, '../.generated/renderer'), emptyOutDir: true } })
}
if (process.argv[1] === fileURLToPath(import.meta.url)) await buildRenderer()
