import type { NginxPreset } from './nginxSiteConfig'
import { isSerialPath, parseSerialSettings, type SerialSettings, type SerialApi } from './serial'
import { parseTemplates, type FirewallTemplate } from './operations'
import { groupRows, type StoredGroup } from './hostGroups'
export function isSshHost(host: Pick<Host, 'protocol'>) { return !host.protocol || host.protocol === 'ssh' }
export interface Host { protocol?: 'ssh' | 'rdp' | 'serial'; serial?: SerialSettings; domain?: string; id: string; name: string; address: string; port: number; username: string; group: string; tags: string[]; favorite: boolean; auth: 'key' | 'password'; note: string }
export interface Workspace { nginxTemplates?:Partial<Record<NginxPreset,string>>; supervisorTemplate?:string; firewallTemplates?:FirewallTemplate[]; version: 1; hosts: Host[]; groups: StoredGroup[]; theme: 'dark' | 'light'; demo: boolean }
import type { VaultApi } from './vault'
import type { FileApi } from './files'
import type { SshApi } from './ssh'
import type { WindowApi } from './window'
import type { SnippetApi } from './snippets'
import type { SecurityApi } from './security'
import type { HostSystemsApi } from './hostSystems'
export interface WorkspaceSnapshot { imported?:boolean; revision:number; data:Workspace|null }
export interface DesktopApi {
  apiClient?: import('./apiClient').ApiClient
  toolbox?: import('./toolbox').ToolboxApi
  dataSources?: import('./dataSources').DataSourcesApi
  pivCard?:import("./pivCard").PivCard; team?:import('./team').TeamApi; terminalSettings?: {read():string|null;write(value:string):boolean}; vmrack?:import("./vmrack").VmrackApi; serial?:SerialApi; fido?:import("./fido").FidoApi; rdp?:import('./rdp').RdpApi; window?:WindowApi; snippets?:SnippetApi; security?:SecurityApi; hostSystems?:HostSystemsApi; vault:VaultApi; files: FileApi; ssh: SshApi; load(): Promise<Workspace | null>; snapshot():Promise<WorkspaceSnapshot>; onWorkspaceChange(callback:(snapshot:WorkspaceSnapshot)=>void):()=>void; onVaultChange(callback:()=>void):()=>void; save(data:Workspace,base:Workspace):Promise<WorkspaceSnapshot> }
export function parseWorkspace(value: unknown): Workspace {
  if (!value || typeof value !== 'object') throw new Error('配置格式无效')
  const data = value as Workspace
  if (data.version !== 1 || !Array.isArray(data.hosts) || !Array.isArray(data.groups) || !['dark','light'].includes(data.theme) || typeof data.demo !== 'boolean') throw new Error('配置版本或结构无效')
  if (data.hosts.length > 5000 || data.groups.length > 500) throw new Error('配置超过数量限制')
  const text = (v: unknown, max = 256): v is string => typeof v === 'string' && v.length <= max
  if (data.supervisorTemplate !== undefined && (!text(data.supervisorTemplate, 65536) || !data.supervisorTemplate.trim() || data.supervisorTemplate.includes('\0'))) throw new Error('Supervisor 模板不能为空、包含空字符或超过 65536 个字符')
  const templates=data.nginxTemplates
  if(templates!==undefined && (!templates || typeof templates!=='object' || Array.isArray(templates)
    || Object.entries(templates).some(([key,value])=>!/^(http|https|redirect|both)-(static|proxy)$/.test(key)
      || !text(value,65536) || !value.trim() || value.includes('\0'))))throw new Error('Nginx 模板格式无效')
  const groupIds = new Set(groupRows(data.groups).map(group => group.id))
  const ids = new Set<string>()
  for (const h of data.hosts) {
    if (!h || !text(h.id) || !h.id || ids.has(h.id) || !text(h.name) || !h.name.trim() || !text(h.address) || !h.address.trim() || !text(h.username) || (h.protocol === 'serial' ? !isSerialPath(h.address) : !h.username.trim() || !Number.isInteger(h.port) || h.port < 1 || h.port > 65535) || !text(h.group) || (h.group !== '' && !groupIds.has(h.group)) || !['key','password'].includes(h.auth) || typeof h.favorite !== 'boolean' || !Array.isArray(h.tags) || h.tags.length > 20 || !h.tags.every(t => text(t,64)) || !text(h.note,4000)) throw new Error('主机配置无效')
    if (h.protocol !== undefined && !['ssh','rdp','serial'].includes(h.protocol) || h.domain !== undefined && (!text(h.domain) || /[\r\n\0]/.test(h.domain)) || h.protocol === 'rdp' && (h.auth !== 'password' || h.address.length > 253 || /[\s\0]/.test(h.address.trim()) || /[\r\n\0]/.test(h.username))) throw new Error('连接协议、域或 RDP 认证无效')
    ids.add(h.id)
  }
  // Return only explicitly allowed metadata, excluding any injected credential fields.
  return {
    ...(templates && Object.keys(templates).length ? {nginxTemplates:{...templates}} : {}),
    ...(data.supervisorTemplate !== undefined ? {supervisorTemplate:data.supervisorTemplate} : {}),
    ...(data.firewallTemplates!==undefined ? {firewallTemplates:parseTemplates(data.firewallTemplates)} : {}), version: 1, groups: data.groups.map(g => typeof g === 'string' ? g : {id:g.id, name:g.name, parent:g.parent, ...(g.order === undefined ? {} : {order:g.order})}), theme: data.theme, demo: data.demo, hosts: data.hosts.map(h => ({ ...(h.protocol === 'serial' ? {serial:parseSerialSettings(h.serial)} : {}), ...(h.protocol ? {protocol:h.protocol} : {}), ...(h.protocol === 'rdp' && h.domain ? {domain:h.domain} : {}), id: h.id, name: h.name, address: h.address, port: h.protocol === 'serial' ? 0 : h.port, username: h.protocol === 'serial' ? '' : h.username, group: h.group, tags: [...h.tags], favorite: h.favorite, auth: h.protocol === 'serial' ? 'password' : h.auth, note: h.note })) }
}
export function createEmptyWorkspace(): Workspace {
  return { version: 1, hosts: [], groups: [], theme: 'dark', demo: false }
}
