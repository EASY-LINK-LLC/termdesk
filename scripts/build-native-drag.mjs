import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// No node-gyp, network downloads, or third-party native packages are needed.
// --check performs only Objective-C++ syntax checking and never writes a .node.
const project = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const options = { check: false, headers: process.env.NODE_API_HEADERS || process.env.npm_config_nodedir, output: join(project, 'native', 'finder-drag.node'), arch: process.arch }
for (let index = 0; index < args.length; index++) {
  const argument = args[index]
  if (argument === '--check') options.check = true
  else if (['--headers', '--output', '--arch'].includes(argument) && args[index + 1]) options[argument.slice(2)] = args[++index]
  else if (argument === '--help') {
    console.log('Usage: node scripts/build-native-drag.mjs [--check] [--headers <node-headers>] [--output <addon.node>] [--arch arm64|x64]')
    process.exit(0)
  } else throw new Error('Unknown or incomplete option: ' + argument)
}
if (process.platform !== 'darwin') {
  console.log('Finder drag bridge: skipped on ' + process.platform)
  process.exit(0)
}
if (!['arm64', 'x64'].includes(options.arch)) throw new Error('Unsupported native architecture: ' + options.arch)
const source = join(project, 'native', 'finder-drag.mm')
if (!options.check && existsSync(options.output)) {
  const binary = readFileSync(options.output)
  const cpu = options.arch === 'arm64' ? 0x0100000c : 0x01000007
  if (binary.length >= 8 && binary.readUInt32LE(0) === 0xfeedfacf && binary.readUInt32LE(4) === cpu && statSync(options.output).mtimeMs >= Math.max(statSync(source).mtimeMs, statSync(fileURLToPath(import.meta.url)).mtimeMs)) {
    console.log('Finder drag bridge: up to date for ' + options.arch)
    process.exit(0)
  }
}
const candidates = []
const add = path => { if (path) candidates.push(resolve(path), resolve(path, 'include', 'node')) }
add(options.headers)
add(join(dirname(process.execPath), '..', 'include', 'node'))
add('/opt/homebrew/include/node')
add('/usr/local/include/node')
for (const cache of [join(homedir(), 'Library', 'Caches', 'node-gyp'), join(homedir(), '.cache', 'node-gyp'), join(homedir(), '.electron-gyp'), join(homedir(), 'Library', 'Caches', 'electron-gyp')]) {
  if (!existsSync(cache)) continue
  for (const version of readdirSync(cache).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) add(join(cache, version, 'include', 'node'))
}
const headers = candidates.find(path => existsSync(join(path, 'node_api.h')) && existsSync(join(path, 'js_native_api.h')))
if (!headers) throw new Error('Node-API headers are unavailable. Set NODE_API_HEADERS or pass --headers <directory containing node_api.h>.')
const compiler = spawnSync('xcrun', ['--find', 'clang++'], { encoding: 'utf8' })
if (compiler.error || compiler.status !== 0) throw new Error('The macOS command line tools (clang++) are required for the Finder drag bridge.')
const sdk = spawnSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8' })
if (sdk.error || sdk.status !== 0) throw new Error('The macOS SDK is required for the Finder drag bridge.')
const common = ['-std=c++17', '-fobjc-arc', '-fblocks', '-DNAPI_VERSION=8', '-DNODE_GYP_MODULE_NAME=termdesk_finder_drag', '-mmacosx-version-min=11.0', '-isysroot', sdk.stdout.trim(), '-arch', options.arch === 'x64' ? 'x86_64' : 'arm64', '-I', headers, source]
let temporary
if (options.check) common.push('-fsyntax-only')
else {
  const output = resolve(options.output)
  mkdirSync(dirname(output), { recursive: true })
  temporary = output + '.' + process.pid + '.tmp'
  common.push('-bundle', '-undefined', 'dynamic_lookup', '-fvisibility=hidden', '-framework', 'AppKit', '-framework', 'Foundation', '-o', temporary)
}
const result = spawnSync(compiler.stdout.trim(), common, { stdio: 'inherit' })
if (result.error || result.status !== 0) {
  if (temporary) rmSync(temporary, { force: true })
  throw result.error || new Error('Finder drag bridge ' + (options.check ? 'syntax check' : 'compilation') + ' failed')
}
if (temporary) renameSync(temporary, resolve(options.output))
console.log('Finder drag bridge: ' + (options.check ? 'syntax check passed (no binary written)' : 'compiled for ' + options.arch))
