const { execFileSync } = require('node:child_process')
const { join } = require('node:path')

module.exports = async function packWindowsFido(context) {
  if (context.electronPlatformName !== 'win32') return
  const python = process.platform === 'win32' ? 'python' : 'python3'
  const target = join(context.appOutDir, 'resources', 'fido2')
  execFileSync(python, ['-I', '-B', join(__dirname, 'pack-windows-fido.py'), target], { stdio: 'inherit' })
}
