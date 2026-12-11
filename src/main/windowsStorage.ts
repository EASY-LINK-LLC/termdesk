import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, sep } from 'node:path'
import type { App } from 'electron'

function within(parent: string, child: string) {
  const path = relative(parent, child)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
}

// Preserve old Chromium storage before Chromium opens its first session.
// Local State belongs to userData (including the Windows encryption key).
const legacySessionEntries = ['Local Storage', 'Cache', 'Code Cache', 'GPUCache', 'Network',
  'DawnGraphiteCache', 'DawnWebGPUCache', 'DawnCache', 'GrShaderCache', 'ShaderCache',
  'blob_storage', 'Session Storage', 'Shared Dictionary', 'Dictionaries']

function migrateSessionEntry(source: string, cache: string, name: string) {
  const target = join(cache, name)
  if (!existsSync(source) || existsSync(target) || lstatSync(source).isSymbolicLink()) return
  try {
    renameSync(source, target)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
    const staging = mkdtempSync(join(cache, '.migrate-'))
    try {
      const copy = join(staging, name)
      cpSync(source, copy, { recursive: true, verbatimSymlinks: true })
      renameSync(copy, target)
      rmSync(source, { recursive: true })
    } finally {
      rmSync(staging, { recursive: true, force: true })
    }
  }
}

export function configureWindowsStorage(app: Pick<App, 'getPath'|'setPath'>, localBase: string, tempBase: string) {
  if (!isAbsolute(localBase) || !isAbsolute(tempBase)) throw new Error('Windows 缓存和临时目录必须是绝对路径')
  const personal = app.getPath('userData')
  const cache = join(localBase, 'TermDesk')
  const temp = join(tempBase, 'TermDesk')
  for (const path of [personal, cache, temp]) {
    mkdirSync(path, { recursive: true })
    if (lstatSync(path).isSymbolicLink()) throw new Error('TermDesk 数据目录不能是链接')
  }
  const roots = [personal, cache, temp].map(path => realpathSync.native(path))
  if (roots.some((root, index) => roots.some((other, i) => index !== i && within(root, other)))) {
    throw new Error('TermDesk 的个人配置、缓存和临时目录必须相互独立')
  }
  for (const name of legacySessionEntries) migrateSessionEntry(join(personal, name), cache, name)
  app.setPath('sessionData', cache)
  app.setPath('temp', temp)
  for (const [key, name] of [['logs', 'logs'], ['crashDumps', 'Crashpad']] as const) {
    const path = join(temp, name)
    mkdirSync(path, { recursive: true })
    app.setPath(key, path)
  }
  return { temp, cache }
}

export function clearWindowsTemp(path: string) {
  rmSync(path, { recursive: true, force: true, maxRetries: 6, retryDelay: 150 })
}

export function terminalSettingsFile(directory: string, value?: string) {
  const path = join(directory, 'terminal-preferences.json')
  if (value === undefined) return existsSync(path) ? readFileSync(path, 'utf8') : null
  if (typeof value !== 'string' || value.length > 256) throw new Error('终端外观设置无效')
  const {theme, fontSize} = JSON.parse(value)
  if (typeof theme !== 'string' || !/^[a-z-]{1,32}$/.test(theme) ||
      !Number.isInteger(fontSize) || fontSize < 10 || fontSize > 24) throw new Error('终端外观设置无效')
  const data = JSON.stringify({theme, fontSize})
  writeFileSync(path + '.tmp', data)
  renameSync(path + '.tmp', path)
  return data
}
