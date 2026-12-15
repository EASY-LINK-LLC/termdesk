const { extractFile } = require('@electron/asar')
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
  const main = extractFile(join(resources, 'app.asar'), join('out', 'main', 'index.js'))
  if (main.includes('openapi-la.global.test.com') || main.includes('vmrackDev = true')) {
    throw new Error('安装包包含 VMRack 测试环境，请停止开发进程并重新执行生产构建。')
  }
  if (!windows) return
  if (!main.includes('termdesk-yubikey.exe')) throw new Error('Windows 主进程未接入 YubiKey 服务。')
  await packWindowsFido(context)
  for (const name of ['fido2/termdesk-yubikey.exe', 'fido2/windows_reader.py', 'rdp/termdesk-rdp-host.exe']) {
    const file = statSync(join(resources, name))
    if (!file.isFile() || !file.size) throw new Error('缺少 Windows 组件 ' + name)
  }
}
