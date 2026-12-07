import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

// Reuse local Node-API headers and Command Line Tools; never download dependencies.
const directory = dirname(fileURLToPath(import.meta.url))
const args = process.argv.slice(2)
const options = { check: false, headers: process.env.NODE_API_HEADERS || process.env.npm_config_nodedir, arch: process.arch }
for (let index = 0; index < args.length; index++) {
  const argument = args[index]
  if (argument === '--check') options.check = true
  else if (['--headers', '--arch'].includes(argument) && args[index + 1]) options[argument.slice(2)] = args[++index]
  else throw new Error('Unknown or incomplete option: ' + argument)
}
if (process.platform !== 'darwin') {
  console.log('RDP file pasteboard: skipped on ' + process.platform)
  process.exit(0)
}
if (!['arm64', 'x64'].includes(options.arch)) throw new Error('Unsupported native architecture')
const source = join(directory, 'pasteboard.mm'), output = join(directory, 'out/pasteboard.node')
if (!options.check && existsSync(output)) {
  const binary = readFileSync(output), cpu = options.arch === 'arm64' ? 0x0100000c : 0x01000007
  if (binary.length >= 8 && binary.readUInt32LE(0) === 0xfeedfacf && binary.readUInt32LE(4) === cpu && statSync(output).mtimeMs >= Math.max(statSync(source).mtimeMs, statSync(fileURLToPath(import.meta.url)).mtimeMs)) {
    console.log('RDP file pasteboard: up to date for ' + options.arch)
    process.exit(0)
  }
}
const candidates = []
const add = path => { if (path) candidates.push(resolve(path), resolve(path, 'include/node')) }
add(options.headers)
add(join(dirname(process.execPath), '../include/node'))
add('/opt/homebrew/include/node'); add('/usr/local/include/node')
for (const cache of [join(homedir(), 'Library/Caches/node-gyp'), join(homedir(), '.cache/node-gyp'), join(homedir(), '.electron-gyp'), join(homedir(), 'Library/Caches/electron-gyp')]) {
  if (existsSync(cache)) for (const version of readdirSync(cache).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))) add(join(cache, version, 'include/node'))
}
const headers = candidates.find(path => existsSync(join(path, 'node_api.h')) && existsSync(join(path, 'js_native_api.h')))
if (!headers) throw new Error('Node-API headers unavailable; set NODE_API_HEADERS to the existing header directory')
const compiler = spawnSync('xcrun', ['--find', 'clang++'], { encoding: 'utf8' })
const sdk = spawnSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8' })
if (compiler.error || compiler.status !== 0 || sdk.error || sdk.status !== 0) throw new Error('macOS Command Line Tools and SDK are required')
const flags = ['-std=c++17', '-fobjc-arc', '-fblocks', '-DNAPI_VERSION=8', '-DNODE_GYP_MODULE_NAME=termdesk_rdp_pasteboard', '-mmacosx-version-min=11.0', '-isysroot', sdk.stdout.trim(), '-arch', options.arch === 'x64' ? 'x86_64' : 'arm64', '-I', headers, source]
let temporary
if (options.check) flags.push('-fsyntax-only')
else {
  mkdirSync(dirname(output), { recursive: true })
  temporary = output + '.' + process.pid + '.tmp'
  flags.push('-bundle', '-undefined', 'dynamic_lookup', '-fvisibility=hidden', '-framework', 'AppKit', '-framework', 'Foundation', '-o', temporary)
}
const result = spawnSync(compiler.stdout.trim(), flags, { stdio: 'inherit' })
if (result.error || result.status !== 0) {
  if (temporary) rmSync(temporary, { force: true })
  throw result.error || new Error('RDP pasteboard native compilation failed')
}
if (temporary) renameSync(temporary, output)
console.log('RDP file pasteboard: ' + (options.check ? 'syntax check passed' : 'compiled for ' + options.arch))
