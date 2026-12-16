const { extractFile, listPackage } = require('@electron/asar')
const { join } = require('node:path')
const { statSync } = require('node:fs')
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
  await packWindowsFido(context)
  for (const name of ['fido2/termdesk-yubikey.exe', 'fido2/windows_reader.py', 'rdp/termdesk-rdp-host.exe']) {
    const file = statSync(join(resources, name))
    if (!file.isFile() || !file.size) throw new Error('缺少 Windows 组件 ' + name)
  }
}
