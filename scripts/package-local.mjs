// Fast, local-only Mac ARM64 + Windows x64 builds. Release builds use their own hooks.
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

if (process.platform !== 'darwin' || process.arch !== 'arm64') throw Error('本地双端打包需要 Apple Silicon Mac')
process.chdir(fileURLToPath(new URL('..', import.meta.url)))
const start = Date.now()
const cache = resolve('../.codex/termdesk/build')
const mac = 'prototypes/rdp/native/macos'
const win = 'prototypes/rdp/native/windows'
const plugin = 'prototypes/rdp/file-plugin'
const electron = JSON.parse(readFileSync('node_modules/electron/package.json')).version
const { version } = JSON.parse(readFileSync('package.json'))
const build = version + '-local-' + start
process.env.GOCACHE = join(cache, 'go')
process.env.ELECTRON_BUILDER_CACHE = join(cache, 'electron-builder')
const archives = join(cache, 'electron')
mkdirSync(archives, { recursive: true })

// Preserve paths used by CMake, OpenSSL and existing standalone build scripts.
for (const [path, name] of [[mac + '/.cache', 'rdp-mac'], [win + '/out/toolchain', 'rdp-windows-toolchain'],
  ['native/fido2/out/downloads', 'fido-downloads']]) {
  const target = join(cache, name)
  mkdirSync(target, { recursive: true })
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true })
    symlinkSync(relative(dirname(path), target), path, 'dir')
  }
}

function run(command, args, cwd = '.') {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd, stdio: 'inherit' })
    child.on('error', fail)
    child.on('close', code => code === 0 ? done() : fail(Error(command + ' exited ' + code)))
  })
}

// Include generated files, too. An intervening dev build may have replaced out/.
function fingerprint(paths) {
  const hash = createHash('sha256')
  function add(path) {
    hash.update(path).update('\0')
    if (!existsSync(path)) return hash.update('missing')
    if (statSync(path).isDirectory()) {
      for (const file of readdirSync(path).sort()) add(join(path, file))
    } else hash.update(createHash('sha256').update(readFileSync(path)).digest())
  }
  paths.forEach(add)
  return hash.digest('hex')
}

async function incremental(name, sources, outputs, compile) {
  const stamp = join(cache, name + '.stamp')
  const inputs = fingerprint(['scripts/package-local.mjs', ...sources])
  if (outputs.every(existsSync) && existsSync(stamp) &&
      readFileSync(stamp, 'utf8') === inputs + fingerprint(outputs)) {
    console.log('复用 ' + name)
    return
  }
  await compile()
  writeFileSync(stamp, inputs + fingerprint(outputs))
}

async function prepareMac() {
  const ssl = process.env.TERMDESK_RDP_OPENSSL_DIR || resolve(mac, '.cache/openssl-macos12')
  if (!existsSync(join(ssl, 'include/openssl/ssl.h')) && !process.env.TERMDESK_RDP_OPENSSL_DIR) {
    await run('python3', ['build-openssl.py'], mac)
  }
  const prefix = mac + '/.cache/prefix'
  const fresh = existsSync(prefix + '/include/freerdp3') &&
    spawnSync('shasum', ['-a', '256', '-c', '.cache/prefix/smartcard.sha256'], { cwd: mac }).status === 0
  if (!fresh) await run('bash', ['build.sh'], mac)
  const sources = readdirSync(mac).filter(f => /\.(mm|hpp|sh|py|patch)$/.test(f)).map(f => join(mac, f))
  const out = mac + '/out'
  await incremental('rdp-mac-helper', [...sources, prefix + '/smartcard.sha256', join(ssl, 'lib/libssl.3.dylib'),
    join(ssl, 'lib/libcrypto.3.dylib')], [out + '/termdesk-freerdp', out + '/lib', out + '/OpenSSL-LICENSE', out + '/FreeRDP-LICENSE'], async () => {
    if (!fresh) return // build.sh already linked and bundled the helper
    mkdirSync(out + '/lib', { recursive: true })
    await run('bash', ['build-helper.sh'], mac)
    await run('python3', ['bundle.py'], mac)
    await run('codesign', ['--force', '--sign', '-', 'out/termdesk-freerdp'], mac)
  })
}

async function electronDist(platform) {
  const name = 'electron-v' + electron + '-' + platform
  const dest = join(archives, name)
  if (!existsSync(dest)) {
    const archive = readdirSync(archives, { recursive: true }).find(p => p === name + '.zip' || p.endsWith('/' + name + '.zip'))
    if (!archive) return ['--config.electronDownload.cache=' + archives]
    const temp = dest + '.' + process.pid
    await run('ditto', ['-x', '-k', join(archives, archive), temp])
    renameSync(temp, dest)
  }
  return ['--config.electronDist=' + dest]
}

const macDist = electronDist('darwin-arm64')
const winDist = electronDist('win32-x64')
const shared = Promise.all([
  run(process.execPath, ['scripts/prepare-ssh2.mjs']).then(() =>
    incremental('vite', ['src', 'resources', 'public', 'electron.vite.config.ts', 'package.json', 'package-lock.json',
      ...readdirSync('.').filter(p => p.startsWith('.env'))], ['out/main', 'out/preload', 'out/renderer'],
      () => run('node_modules/.bin/electron-vite', ['build']))),
  incremental('rdp-windows', ['scripts/build-rdp-windows.mjs', plugin + '/TermDeskFiles.cs',
    ...readdirSync(win).filter(f => /\.(cs|manifest)$/.test(f)).map(f => join(win, f))],
    [win + '/out/termdesk-rdp-host.exe', plugin + '/TermDeskFiles.exe'],
    () => run(process.execPath, ['scripts/build-rdp-windows.mjs']))
])
const nativeMac = Promise.all([prepareMac(), run(process.execPath, ['scripts/build-native-drag.mjs']),
  run(process.execPath, [mac + '/build-pasteboard.mjs'])])

async function pack(os, args, dist, prerequisites) {
  const [options] = await Promise.all([dist, shared, prerequisites])
  const output = join('release', os, build)
  await run('node_modules/.bin/electron-builder', ['--config', 'config/electron-builder.local.cjs',
    '--config.directories.output=' + output, ...options, ...args, '--publish', 'never'])
  console.log(resolve(output), (Date.now() - start) / 1000 + 's')
}
await Promise.all([pack('mac', ['--mac', 'dir', '--arm64'], macDist, nativeMac),
  pack('win', ['--win', 'nsis', '--x64'], winDist)])
