import type { Host } from './model'

export interface TerminalTab {
  id: string
  host: Host
  ordinal: number
  initialCredentialId?: string
  title?: string
}

// A tab owns a connection; the original host identity still owns its saved credentials.
export function createTerminalTabFactory() {
  const ordinals = new Map<string, number>()
  return (host: Host, openTabs?: readonly TerminalTab[]): TerminalTab => {
    if (openTabs && !openTabs.some(tab => tab.host.id === host.id)) ordinals.delete(host.id)
    const ordinal = (ordinals.get(host.id) || 0) + 1
    ordinals.set(host.id, ordinal)
    return { id: crypto.randomUUID(), host: { ...host, tags: [...host.tags] }, ordinal }
  }
}

export function terminalTabNumber(tab: TerminalTab): number | undefined {
  return tab.ordinal > 1 ? tab.ordinal - 1 : undefined
}

export function terminalTabName(tab: TerminalTab) {
  const name = tab.title?.trim() || tab.host.name
  const number = terminalTabNumber(tab)
  return number === undefined ? name : `${name} (${number})`
}

export function reorderTerminalTab<T extends {id:string}>(tabs: T[], id: string, targetId: string, after: boolean) {
  const source = tabs.findIndex(tab => tab.id === id)
  const target = tabs.findIndex(tab => tab.id === targetId)
  if (source < 0 || target < 0 || source === target) return tabs
  const position = target + Number(after) - Number(source < target)
  if (position === source) return tabs
  const ordered = tabs.slice()
  ordered.splice(source, 1)
  ordered.splice(position, 0, tabs[source])
  return ordered
}

export function activeTabAfterClose(tabs: readonly {id:string}[], closingId: string, activeId: string) {
  if (closingId !== activeId) return activeId
  const index = tabs.findIndex(tab => tab.id === closingId)
  return tabs[index - 1]?.id || tabs[index + 1]?.id || ''
}
