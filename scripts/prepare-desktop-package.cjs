const { execFileSync, spawnSync } = require('node:child_process')
const { existsSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const checkRdpPackage = require('./check-rdp-package.cjs')

// Run for every Windows target, including direct electron-builder invocations.
// Never fall back to an earlier helper if the compiler or toolchain is missing.
module.exports = async function prepareDesktopPackage(context) {
  const cwd = context.packager.projectDir
  if (context.electronPlatformName === 'darwin') {
    const mac = join(cwd, 'prototypes/rdp/native/macos')
    // The CI cache contains only out/ and is keyed on all native sources.
    if (existsSync(join(mac, '.cache/prefix/include/freerdp3'))) {
      const fresh = existsSync(join(mac, '.cache/prefix/smartcard.sha256')) &&
        spawnSync('shasum', ['-a', '256', '-c', '.cache/prefix/smartcard.sha256'], { cwd: mac }).status === 0
      if (!fresh && !process.env.TERMDESK_RDP_OPENSSL_DIR && !existsSync(join(mac, '.cache/openssl-macos12/include/openssl/ssl.h'))) {
        execFileSync('python3', ['build-openssl.py'], { cwd: mac, stdio: 'inherit' })
      }
      execFileSync('bash', [fresh ? 'build-helper.sh' : 'build.sh'], { cwd: mac, stdio: 'inherit' })
    }
    const helper = join(mac, 'out/termdesk-freerdp')
    if (existsSync(helper) && !['public-key-response', 'smartcard-share', 'login-response'].every(marker => readFileSync(helper).includes(marker))) {
      throw new Error('Mac RDP 助手缺少公钥、智能卡或登录签名通道，请重新运行 prototypes/rdp/native/macos/build.sh')
    }
  }
  if (context.electronPlatformName === 'win32') {
    const options = { cwd, stdio: 'inherit' }
    if (process.platform === 'win32') {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-File',
        join(cwd, 'prototypes/rdp/native/windows/build.ps1')], options)
    } else {
      execFileSync(process.execPath, [join(cwd, 'scripts/build-rdp-windows.mjs')], options)
    }
  }
  await checkRdpPackage(context)
}
