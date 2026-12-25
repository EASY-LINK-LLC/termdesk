export const MAX_GROUP_DEPTH = 5

export interface HostGroup {
  id: string
  name: string
  parent: string
  order?: number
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
    if (group.order !== undefined && (!Number.isSafeInteger(group.order) || group.order < 0)) throw new Error('分组顺序无效')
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
    siblings.sort((a, b) => (a.order ?? Infinity) - (b.order ?? Infinity) || (nameOrder?.compare(a.name, b.name) ?? 0))
    for (const { id, name, parent: parentId, order } of siblings) {
      if (ancestors.length >= MAX_GROUP_DEPTH) throw new Error('分组最多支持五级')
      const lineage = [...ancestors, id]
      const path = prefix ? prefix + ' / ' + name : name
      rows.push({ id, name, parent: parentId, ...(order === undefined ? {} : {order}), lineage, path })
      visit(id, lineage, path)
    }
  }
  visit('', [], '')
  if (rows.length !== groups.length) throw new Error('上级分组不存在或分组形成循环')
  return rows
}

export type GroupPlacement = 'inside' | 'before' | 'after'

// Parent links, including those of hosts, use stable IDs. Only the moved
// group's parent and the destination siblings' explicit order can change.
export function moveHostGroup(groups: StoredGroup[], id: string, target: string, placement: GroupPlacement, nameOrder: Intl.Collator): StoredGroup[] {
  const rows = groupRows(groups, nameOrder)
  const source = rows.find(row => row.id === id)
  const anchor = rows.find(row => row.id === target)
  if (!source || (!anchor && (target || placement !== 'inside'))) throw new Error('分组已变更，请重新拖动')
  if (id === target) return groups
  const parent = placement === 'inside' ? target : anchor!.parent
  const destination = rows.find(row => row.id === parent)
  if (destination?.lineage.includes(id)) throw new Error('不能将分组移到自身或子分组中')
  const updated: HostGroup = {id, name:source.name, parent}
  if (placement === 'inside') {
    if (source.parent === parent) return groups
    const next = groups.map(g => groupId(g) === id ? updated : g)
    groupRows(next)
    return next
  }
  const siblings = rows.filter(row => row.parent === parent)
  const ordered = siblings.filter(row => row.id !== id)
  ordered.splice(ordered.indexOf(anchor!) + Number(placement === 'after'), 0, {...source, parent})
  if (source.parent === parent && ordered.every((row, i) => row.id === siblings[i].id)) return groups
  const positions = new Map(ordered.map(({id, name}, order) => [id, {id, name, parent, order}]))
  const next = groups.map(g => positions.get(groupId(g)) ?? g)
  groupRows(next)
  return next
}
