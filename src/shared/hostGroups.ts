export const MAX_GROUP_DEPTH = 5

export interface HostGroup {
  id: string
  name: string
  parent: string
}

// Earlier workspaces used each root group's literal name as its identifier.
export type StoredGroup = string | HostGroup
export interface GroupRow extends HostGroup {
  lineage: string[]
  path: string
}

export function groupId(group: StoredGroup): string {
  return typeof group === 'string' ? group : group.id
}

export function groupRows(groups: StoredGroup[], nameOrder?: Intl.Collator): GroupRow[] {
  const children = new Map<string, HostGroup[]>()
  const ids = new Set<string>()
  for (const source of groups) {
    const group = typeof source === 'string' ? { id: source, name: source, parent: '' } : source
    if (!group || typeof group.id !== 'string' || !group.id.trim() || group.id.length > 256 ||
        typeof group.name !== 'string' || !group.name.trim() || group.name.length > 256 ||
        typeof group.parent !== 'string' || ids.has(group.id)) throw new Error('分组格式无效')
    const siblings = children.get(group.parent) ?? []
    if (siblings.some(item => item.name === group.name)) throw new Error('同级分组名称已存在')
    ids.add(group.id)
    siblings.push(group)
    children.set(group.parent, siblings)
  }

  const rows: GroupRow[] = []
  function visit(parent: string, ancestors: string[], prefix: string) {
    const siblings = children.get(parent)
    if (!siblings) return
    if (nameOrder) siblings.sort((a, b) => nameOrder.compare(a.name, b.name))
    for (const { id, name, parent: parentId } of siblings) {
      if (ancestors.length >= MAX_GROUP_DEPTH) throw new Error('分组最多支持五级')
      const lineage = [...ancestors, id]
      const path = prefix ? prefix + ' / ' + name : name
      rows.push({ id, name, parent: parentId, lineage, path })
      visit(id, lineage, path)
    }
  }
  visit('', [], '')
  if (rows.length !== groups.length) throw new Error('上级分组不存在或分组形成循环')
  return rows
}
