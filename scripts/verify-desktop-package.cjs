const { extractFile, listPackage } = require('@electron/asar')
const { createHash } = require('node:crypto')
const { join } = require('node:path')
const { statSync, readFileSync } = require('node:fs')
const packWindowsFido = require('./pack-windows-fido.cjs')

module.exports = async function verifyDesktopPackage(context) {
  const windows = context.electronPlatformName === 'win32'
  if (!windows && context.electronPlatformName !== 'darwin') return
  const resources = windows
    ? join(context.appOutDir, 'resources')
    : join(context.appOutDir, 'TermDesk.app', 'Contents', 'Resources')
  // The dev server can rewrite out/main while electron-builder copies files.
  // Inspect the packed program, not the mutable build directory.
  // ASAR splits internal directories using the build host's path separator.
  const archive = join(resources, 'app.asar')
  const main = extractFile(archive, join('out', 'main', 'index.js'))
  const root = context.packager.projectDir
  const signer = join(resources, 'security', windows ? 'termdesk-team.exe' : 'termdesk-team')
  const targetHash = JSON.parse(readFileSync(join(root, 'src/main/team/signer-resources.json'), 'utf8'))[windows ? 'win32-x64' : 'darwin-arm64']
  if (createHash('sha256').update(readFileSync(signer)).digest('hex') !== targetHash || !main.includes(targetHash))
    throw new Error('团队签署组件与本次主进程不匹配，请重新构建签署组件及桌面。')
  if (!readFileSync(join(resources, 'rdp', 'guacamole-common-js-LICENSE')).equals(readFileSync(join(root, 'node_modules/guacamole-common-js/LICENSE'))))
    throw new Error('团队桌面协议组件许可文件与本地依赖不匹配。')
  // Vitest can synthesize CommonJS named exports that native ESM cannot link.
  // Check the final main-process imports before producing either installer.
  const ssh2 = await import('ssh2')
  for (const [, names] of main.toString().matchAll(/\bimport\s+(?:[\w$]+\s*,\s*)?\{([^}]*)\}\s*from\s*['"]ssh2['"]/g)) {
    for (const binding of names.split(',')) {
      const name = binding.trim().split(/\s+as\s+/)[0]
      if (name && !Object.hasOwn(ssh2, name)) throw new Error('主进程引用了 ssh2 不支持的命名导出 ' + name)
    }
  }
  if (main.includes('openapi-la.global.test.com') || main.includes('vmrackDev = true')) {
    throw new Error('安装包包含 VMRack 测试环境，请停止开发进程并重新执行生产构建。')
  }
  // Platform-specific "files" overrides can silently turn the allowlist into **/*.
  const paths = listPackage(archive).map(name => name.replaceAll('\\', '/'))
  const unexpected = paths.find(name =>
    name !== '/package.json' && !/^\/(out|node_modules)(\/|$)/.test(name) &&
    !/^\/prototypes(\/rdp(\/[^/]+\.cjs)?)?$/.test(name))
  if (unexpected) throw new Error('安装包包含非运行文件 ' + unexpected)
  const duplicate = paths.find(name => /^\/node_modules\/(vue|@vue|@lucide|@xterm|reka-ui|uqr)$/.test(name))
  if (duplicate) throw new Error('安装包重复包含前端依赖 ' + duplicate)
  const target = windows ? 'win32-x64' : 'darwin-x64+arm64'
  const serial = paths.filter(name => name.startsWith('/node_modules/@serialport/bindings-cpp/prebuilds/') && name.endsWith('.node'))
  if (serial.length !== 1 || !serial[0].includes('/' + target + '/')) {
    throw new Error('安装包必须只包含目标平台的串口模块 ' + target)
  }
  if (!windows) return
  if (!main.includes('termdesk-yubikey.exe')) throw new Error('Windows 主进程未接入 YubiKey 服务。')
  for (const [source, name] of [
    ['native/windows/out/termdesk-rdp-host.exe', 'termdesk-rdp-host.exe'],
    ['file-plugin/TermDeskFiles.exe', 'TermDeskFiles.exe']
  ]) {
    const current = readFileSync(join(root, 'prototypes/rdp', source))
    if (!current.equals(readFileSync(join(resources, 'rdp', name)))) throw new Error('安装包中的 RDP 组件与本次编译不一致：' + name)
  }
  for (const name of paths.filter(p => /^\/prototypes\/rdp\/[^/]+\.cjs$/.test(p) || /^\/out\/.+\.(?:[cm]?js|css|html)$/.test(p))) {
    const path = join(...name.slice(1).split('/'))
    if (!extractFile(archive, path).equals(readFileSync(join(root, path)))) throw new Error('打包期间构建文件发生变化，请重新打包：' + name)
  }
  // The service binds the digest of the copied runtime. Verify its inputs
  // first so that a stale worker cannot be sealed into a new installer.
  for (const name of ['credentials.py', 'windows_reader.py']) {
    if (!readFileSync(join(root, 'native/fido2', name)).equals(readFileSync(join(resources, 'fido2', name))))
      throw new Error('Windows 安装包的 YubiKey 脚本与源码不一致：' + name)
  }
  await packWindowsFido(context)
  for (const name of ['fido2/termdesk-yubikey.exe', 'fido2/windows_reader.py', 'rdp/termdesk-rdp-host.exe']) {
    const file = statSync(join(resources, name))
    if (!file.isFile() || !file.size) throw new Error('缺少 Windows 组件 ' + name)
  }
}
