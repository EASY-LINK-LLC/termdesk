// The local runner prepares both native targets before either packager
// copies the shared TermDeskFiles.exe. Use the same afterPack checks as a
// release for acceptance builds and preserve the quick local repack path.
const { beforePack, ...base } = require('./electron-builder.json')
module.exports = {
  ...base,
  compression: 'store',
  afterPack: process.env.TERMDESK_VERIFY_LOCAL === '1' ? base.afterPack : 'scripts/pack-windows-fido.cjs'
}
