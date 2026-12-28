import { randomUUID } from 'node:crypto'
import { isIP } from 'node:net'
import type { ConnectionInput, ConnectionProfile, ConnectionSettings } from '../../shared/dataSources'
import type { DocumentStore } from '../workspaceDatabase'

export const sourcesDocument = 'data-sources-v1.json'
export interface SavedSource extends ConnectionSettings { id: string; revision: string; password: string }

function field(value: unknown, max: number) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value)) throw Error('连接信息无效或过长')
  return value.trim()
}
function normalize(input: ConnectionInput, previous?: SavedSource) {
  const { engine, port, tls } = input
  if (!['mysql','postgres','redis'].includes(engine) || typeof tls !== 'boolean') throw Error('连接类型无效')
  const name = field(input.name, 100)
  const host = field(input.host, 253).replace(/^\[([^\]]+)\]$/, '$1')
  const user = field(input.user, 128)
  const database = field(input.database, 128)
  if (!name) throw Error('请输入连接名称')
  if (!isIP(host) && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(host)) throw Error('请输入主机名或 IP 地址')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('端口应为 1 至 65535')
  if (engine !== 'redis' && !user) throw Error('请输入用户名')
  if (engine === 'postgres' && !database) throw Error('请输入数据库名称')
  if (engine === 'redis' && !/^(0|[1-9]\d{0,4})$/.test(database)) throw Error('请输入有效的 Redis 库编号')
  let password = input.password
  if (password === undefined && previous) {
    // Never forward a stored credential to an edited endpoint or downgraded transport.
    if (previous.password && (previous.host !== host || previous.port !== port || previous.engine !== engine ||
        previous.user !== user || previous.tls !== tls)) throw Error('连接地址、账号或安全设置已更改，请重新输入密码')
    password = previous.password
  }
  if (typeof password !== 'string' || password.length > 4096 || password.includes('\0')) throw Error('密码格式无效')
  return { name, engine, host, port, user, database, tls, password }
}
function publicProfile({ password, ...profile }: SavedSource): ConnectionProfile {
  return { ...profile, hasPassword: !!password }
}
export function readSources(text?: string): SavedSource[] {
  if (text === undefined) return []
  const data = JSON.parse(text)
  if (data?.version !== 1 || !Array.isArray(data.items) || data.items.length > 500) throw Error('数据库连接记录无效或超过 500 条')
  const ids = new Set<string>()
  return data.items.map((row: SavedSource) => {
    if (![row?.id, row?.revision].every(id => typeof id === 'string' && /^[0-9a-f-]{36}$/.test(id)) || ids.has(row.id)) throw Error('数据库连接标识无效')
    ids.add(row.id)
    return { ...normalize(row), id: row.id, revision: row.revision }
  })
}

export class SourceProfiles {
  constructor(private store: DocumentStore) {}
  private read() { return readSources(this.store.read(sourcesDocument)) }
  list() { return this.read().map(publicProfile) }
  get(id: string, revision?: string) {
    const entry = this.read().find(item => item.id === id)
    if (!entry || entry.revision !== revision) throw Error('连接已变更，请刷新列表后重试')
    return entry
  }
  resolve(input: ConnectionInput) {
    const previous = input.id ? this.get(input.id, input.revision) : undefined
    return { ...normalize(input,previous), id: previous?.id ?? randomUUID(), revision: randomUUID() }
  }
  save(input: ConnectionInput) {
    const entry = this.resolve(input)
    const items = this.read().filter(item => item.id !== entry.id)
    if (items.length >= 500) throw Error('最多保存 500 条数据库连接')
    this.store.write(sourcesDocument, JSON.stringify({version: 1, items: [entry, ...items]}))
    return publicProfile(entry)
  }
  remove(id: string, revision: string) {
    this.get(id, revision)
    this.store.write(sourcesDocument, JSON.stringify({version: 1, items: this.read().filter(item => item.id !== id)}))
  }
}
