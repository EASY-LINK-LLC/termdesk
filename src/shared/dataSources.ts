export const engines = {
  mysql: { name: 'MySQL', port: 3306, user: 'root', database: '' },
  postgres: { name: 'PostgreSQL', port: 5432, user: 'postgres', database: 'postgres' },
  redis: { name: 'Redis', port: 6379, user: '', database: '0' }
}
export type Engine = keyof typeof engines
export interface ConnectionSettings {
  engine: Engine
  name: string
  host: string
  port: number
  user: string
  database: string
  tls: boolean
}
export interface ConnectionProfile extends ConnectionSettings {
  id: string
  revision: string
  hasPassword: boolean
}
export interface ConnectionInput extends ConnectionSettings {
  id?: string
  revision?: string
  password?: string // Omitted only when retaining a saved password.
}
export interface CatalogItem { schema: string; name: string }
export interface Catalog { items: CatalogItem[]; next?: string }
export type BrowseRequest =
  | { kind: 'table'; item: CatalogItem; offset: number }
  | { kind: 'key'; name: string }
  | { kind: 'query'; text: string }
export const pageSize = 100
export interface GridResult {
  columns: string[]
  rows: (string | null)[][]
  more?: boolean
  truncated?: boolean
  duration: number
}
export interface DataSourcesApi {
  list(): Promise<ConnectionProfile[]>
  save(input: ConnectionInput): Promise<ConnectionProfile>
  remove(id: string, revision: string): Promise<void>
  test(input: ConnectionInput): Promise<void>
  connect(id: string, revision: string): Promise<string>
  catalog(session: string, search: string, cursor: string): Promise<Catalog>
  browse(session: string, request: BrowseRequest): Promise<GridResult>
  disconnect(): Promise<void>
  onClose(callback: (session: string) => void): () => void
}
