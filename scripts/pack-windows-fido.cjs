const { execFileSync } = require('node:child_process')
const { join } = require('node:path')
const { copyFileSync, readFileSync, readdirSync, lstatSync } = require('node:fs')
const { createHash } = require('node:crypto')

// Match runtime.go. Bind the complete isolated worker tree, including native
// modules and python314._pth, to the service image generated for this build.
function runtimeDigest(target) {
  const hash = createHash('sha256')
  const files = readdirSync(target, { recursive: true }).map(name => name.replaceAll('\\', '/')).sort()
  for (const name of files) {
    if (['termdesk-yubikey.exe','Go-LICENSE','x-sys-LICENSE'].includes(name)) continue
    const file = join(target, name)
    const info = lstatSync(file)
    if (info.isDirectory()) continue
    if (!info.isFile()) throw new Error('Unexpected file in Windows FIDO runtime')
    hash.update(name).update('\0').update(createHash('sha256').update(readFileSync(file)).digest())
  }
  return hash.digest('hex')
}

module.exports = async function packWindowsFido(context) {
  if (context.electronPlatformName !== 'win32') return
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const target = join(context.appOutDir, 'resources', 'fido2')
  execFileSync(python, ['-I', '-B', join(__dirname, 'pack-windows-fido.py'), target], { stdio: 'inherit' })
  const cwd = join(__dirname, '../native/fido2/service')
  const env = { ...process.env, GOOS: 'windows', GOARCH: 'amd64', CGO_ENABLED: '0', GOWORK: 'off' }
  const flags = '-ldflags=-s -w -X main.runtimeDigest=' + runtimeDigest(target)
  const edition = context.wailsPreview === true ? ['-tags=termdesk_wails'] : []
  execFileSync('go', ['build', ...edition, '-mod=readonly', '-trimpath', '-buildvcs=false', flags, '-o', join(target, 'termdesk-yubikey.exe'), '.'], { cwd, env, stdio: 'inherit' })
  const sys = execFileSync('go', ['list', '-mod=readonly', '-m', '-f', '{{.Dir}}', 'golang.org/x/sys'], { cwd, env, encoding:'utf8' }).trim()
  copyFileSync(join(sys, 'LICENSE'), join(target, 'x-sys-LICENSE'))
  const goroot = execFileSync('go', ['env', 'GOROOT'], { cwd, env, encoding:'utf8' }).trim()
  copyFileSync(join(goroot, 'LICENSE'), join(target, 'Go-LICENSE'))
}
