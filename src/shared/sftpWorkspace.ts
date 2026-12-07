export type SftpFileTarget = {path:string; action:'preview'|'select'}
import type { Listing, LocalFolder } from './files'

export type FilePaneId = 'left' | 'right'
export interface RdpFilePane { tabId:string; name:string; session:string }
export interface FileSession {
  id: string
  name: string
  address: string
  port?: number
  tags?: string[]
  username?: string
  hostId?: string
  kind?: 'terminal' | 'sftp'
}
export type FileEndpoint =
  | { kind: 'empty' }
 | { kind: 'rdp'; session: string; rootLabel?: string; listing: Listing; busy: boolean }
  | { kind: 'local'; root: LocalFolder; listing: Listing; busy: boolean }
  | { kind: 'remote'; session: string; listing: Listing; busy: boolean }

/** Join a displayed root and relative path, preserving POSIX and Windows root names. */
export function filePaneDisplayPath(root: string, path: string) {
  const windows = /^[a-z]:|^\\\\/i.test(root)
  const base = (windows ? root.replace(/\\/g, '/') : root).replace(/\/+$/, '')
  if (!path) return /^[a-z]:$/i.test(base) ? base + '/' : base || '/'
  return base + '/' + path.replace(/^\/+/, '')
}
