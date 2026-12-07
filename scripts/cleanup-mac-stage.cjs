const { execFileSync } = require('node:child_process')
const { realpathSync, rmSync } = require('node:fs')
const { join, resolve } = require('node:path')
const { version } = require('../package.json')

module.exports = function cleanupMacStage({ artifactPaths }) {
  const output = resolve(__dirname, '../release/mac')
  // Only the arm64 package is supported by the bundled native Mac helpers.
  const archive = join(output, `TermDesk-${version}-mac-arm64.zip`)
  if (!artifactPaths.includes(archive)) return []

  const app = join(output, 'mac-arm64', 'TermDesk.app')
  if (realpathSync(app) !== app) throw new Error('Unexpected TermDesk staging path')
  execFileSync('/usr/bin/unzip', ['-tq', archive])
  rmSync(app, { recursive: true })
  return []
}
