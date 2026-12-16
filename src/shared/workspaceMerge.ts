import { groupId } from './hostGroups'
import { parseWorkspace, type Workspace } from './model'

// Inputs have been normalized by parseWorkspace, including legacy string groups.
function mergeValue<T>(base: T, edit: T, current: T): T {
  const before = JSON.stringify(base), after = JSON.stringify(edit), latest = JSON.stringify(current)
  if (after === before || after === latest) return current
  if (latest === before) return edit
  throw new Error('其他窗口已修改同一项，请重新打开后编辑')
}

function mergeRows<T>(base: T[], edit: T[], current: T[], id: (item: T) => string): T[] {
  const index = (rows: T[]) => new Map(rows.map(row => [id(row), row]))
  const before = index(base), after = index(edit), latest = index(current)
  for (const key of new Set([...before.keys(), ...after.keys()])) {
    const row = mergeValue(before.get(key), after.get(key), latest.get(key))
    if (row === undefined) latest.delete(key)
    else latest.set(key, row)
  }
  return [...latest.values()]
}

export function mergeWorkspace(base: Workspace, edit: Workspace, current: Workspace): Workspace {
  const templateRows=(workspace:Workspace)=>Object.entries(workspace.nginxTemplates??{})
  const templates=mergeRows(templateRows(base),templateRows(edit),templateRows(current),([key])=>key)
  return parseWorkspace({
    nginxTemplates:Object.fromEntries(templates),
    version: 1,
    supervisorTemplate: mergeValue(base.supervisorTemplate, edit.supervisorTemplate, current.supervisorTemplate),
    ...((base.firewallTemplates || edit.firewallTemplates || current.firewallTemplates) ? {firewallTemplates:mergeRows(base.firewallTemplates??[],edit.firewallTemplates??[],current.firewallTemplates??[],item=>item.id)} : {}),
    hosts: mergeRows(base.hosts, edit.hosts, current.hosts, host => host.id),
    groups: mergeRows(base.groups, edit.groups, current.groups, groupId),
    demo: mergeValue(base.demo, edit.demo, current.demo),
    theme: mergeValue(base.theme, edit.theme, current.theme),
  })
}
