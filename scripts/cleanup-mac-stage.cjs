const { execFileSync } = require('node:child_process')
const { realpathSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { version } = require('../package.json')

module.exports = function cleanupMacStage({ artifactPaths }) {
  const output = resolve(__dirname, '../release/mac')
  // Only the arm64 package is supported by the bundled native Mac helpers.
  const base = join(output, `TermDesk-${version}-mac-arm64`)
  const zip = artifactPaths.includes(base + '.zip')
  const xz = artifactPaths.includes(base + '.tar.xz')
  if (!zip && !xz) return []

  const app = join(output, 'mac-arm64', 'TermDesk.app')
  if (realpathSync(app) !== app) throw new Error('Unexpected TermDesk staging path')
  if (zip) execFileSync('/usr/bin/unzip', ['-tq', base + '.zip'])
  if (xz) execFileSync('/usr/bin/tar', ['-tf', base + '.tar.xz'], { stdio: ['ignore', 'ignore', 'inherit'] })
  rmSync(app, { recursive: true })
  return []
}
