// Apply the client-side security-key and login credential cleanup patches on macOS and Windows.
import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
const require = createRequire(import.meta.url)
const root = dirname(require.resolve('ssh2/package.json'))
if (require('ssh2/package.json').version !== '1.17.0') throw Error('Review the SSH security-key patch before updating ssh2')
const diff = readFileSync(new URL('./patches/ssh2-1.17.0-fido.patch', import.meta.url), 'utf8')
for (const file of diff.split(/^--- /m).slice(1)) {
  const [name, , header, ...lines] = file.trimEnd().split('\n')
  if (!header.startsWith('@@') || lines.some(line => line.startsWith('@@'))) throw Error('Expected one hunk per file')
  const path = join(root, 'lib/protocol', name)
  const source = readFileSync(path, 'utf8').replaceAll('\r\n', '\n')
  const hunk = omit => lines.filter(line => !line.startsWith(omit)).map(line => line.slice(1)).join('\n')
  const before = hunk('+'), after = hunk('-')
  if (source.includes(after)) continue
  if (source.split(before).length !== 2) throw Error('Unexpected ssh2 source in ' + name)
  writeFileSync(path, source.replace(before, () => after))
}
