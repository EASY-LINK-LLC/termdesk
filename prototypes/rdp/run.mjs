import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { spawn, execFileSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildRenderer } from './build-renderer.mjs'
execFileSync(process.execPath, [fileURLToPath(new URL('./native/macos/build-pasteboard.mjs', import.meta.url))], { stdio: 'inherit' })
await buildRenderer()
if (!process.argv.includes('--build-only')) {
  const require = createRequire(import.meta.url)
  const electron = require('electron')
  const userData = await mkdtemp(join(tmpdir(), 'termdesk-rdp-prototype-'))
  const env = { ...process.env, TERMDESK_RDP_PROTOTYPE_DATA: userData }
  delete env.ELECTRON_RUN_AS_NODE
  delete env.ELECTRON_RENDERER_URL
  const child = spawn(electron, [fileURLToPath(new URL('./main.cjs', import.meta.url))], { stdio: 'inherit', env })
  const stop = () => child.kill('SIGTERM')
  process.once('SIGINT', stop); process.once('SIGTERM', stop)
  try { await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => { process.exitCode = code ?? 1; resolve() }) }) }
  finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); await rm(userData, { recursive: true, force: true }) }
}
