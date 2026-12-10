import type { FirewallRule, RuleDirection } from './operations'

export interface FirewallRow {
  direction?: RuleDirection | 'forward'
  policy: string
  protocol: string
  ports: string
  source: string
  detail?: string
}

const services = { HTTP: '80', HTTPS: '443', SSH: '22' } as const
const policies = { ALLOW: '允许', DENY: '拒绝', REJECT: '拒绝（回应）', LIMIT: '限速' } as const

function portRange(ports: string) {
  return ports.split(',').map(range => {
    const [first, last = first] = range.split(':')
    return first === last ? first : first + '/' + last
  }).join(', ')
}

function protocolLabel(protocol: string, ports: string) {
  if (protocol === 'TCP') {
    for (const [name, port] of Object.entries(services)) {
      if (ports === port) return name + ' (TCP)'
    }
  }
  return protocol
}

export function templateRow(rule: FirewallRule): FirewallRow {
  const port = String(rule.port)
  const detail = [rule.blocklist && '黑名单优先',rule.zone && '区域 '+rule.zone,rule.iface && '网卡 '+rule.iface,rule.note].filter(Boolean).join(' · ')
  return { direction: rule.direction ?? 'in', policy: policies[rule.action === 'allow' ? 'ALLOW' : 'DENY'], protocol: rule.port===null?'ALL':protocolLabel(rule.protocol.toUpperCase(), port),
    ports: rule.port===null?'-1/-1':portRange(port), source: rule.source, detail }
}

function destination(value: string) {
  const target = value.replace(/\s+\(v6\)/g, '').trim()
  const [qualified, iface] = target.split(/\s+on\s+/)
  const profile = /\s+\(([^()]+)\)$/.exec(qualified)
  const endpoint = profile ? qualified.slice(0, profile.index) : qualified
  const match = /^(?:(\S+)\s+)?(\d+(?::\d+)?(?:,\d+(?::\d+)?)*)(\/[a-z0-9-]+)?$/i.exec(endpoint)
  if (match) {
    const [, address, ports, suffix] = match
    return { protocol: protocolLabel(suffix ? suffix.slice(1).toUpperCase() : 'TCP/UDP', ports),
      ports: portRange(ports), detail: [address, profile?.[1], iface].filter(Boolean).join(' · ') }
  }
  const service = endpoint.toUpperCase()
  if (Object.hasOwn(services, service)) {
    return { protocol: service, ports: portRange(services[service as keyof typeof services]), detail: iface }
  }
  const any = /^(?:Anywhere|any)(?:\/(\w+))?$/i.exec(endpoint)
  if (any || /^(?:icmp|icmpv6|ipv6-icmp|icmp6|tcp|udp|all)$/i.test(endpoint)) {
    return { protocol: any ? (any[1]?.toUpperCase() ?? 'ALL') : service, ports: '-1/-1', detail: iface }
  }
  // Keep unknown UFW application profiles and qualified destinations visible.
  return { protocol: '—', ports: '—', detail: value }
}

export function ufwRows(status: string): FirewallRow[] {
  const rows: FirewallRow[] = []
  for (const line of status.split('\n')) {
    const match = /^\s*(.+?)\s+(ALLOW|DENY|REJECT|LIMIT)(?:\s+(IN|OUT|FWD))?\s+(.+?)\s*$/.exec(line)
    if (!match) continue
    const [, to, action, direction, from] = match
    const [address, ...comments] = from.split(/\s+#\s*/)
    const ipv6 = /\(v6\)/.test(to + ' ' + address) || /:/.test(address.replace(/\s+on\s+.*$/, ''))
    const source = address.replace(/^Anywhere(?: \(v6\))?(?=\s|$)/, ipv6 ? '::/0' : '0.0.0.0/0')
    const target = destination(to)
    if (direction === 'OUT') {
      const remote = to.replace(/\s+\(v6\)/g, '').trim()
      const [first, ...rest] = remote.split(/\s+/)
      const explicitAddress = /^(?:\d{1,3}\.){3}\d{1,3}(?:\/\d+)?$/.test(first) || first.split(':').length > 2
      const endpoint = explicitAddress ? destination(rest.join(' ') || 'Anywhere') : target
      const peer = explicitAddress ? first : ipv6 ? '::/0' : '0.0.0.0/0'
      const local = address.replace(/^Anywhere(?: \(v6\))?$/, '')
      const detail = [endpoint.detail, local && '来源 '+local, ...comments].filter(Boolean).join(' · ')
      rows.push({...endpoint, direction:'out', detail, policy:policies[action as keyof typeof policies], source:peer})
    } else {
      const detail = [target.detail, ...comments].filter(Boolean).join(' · ')
      rows.push({ ...target, direction:direction==='FWD'?'forward':'in', detail, policy: policies[action as keyof typeof policies], source })
    }
  }
  return rows
}

// firewall-cmd --list-all describes one zone. Preserve complex rules verbatim
// when their conditions cannot be represented by the four table columns.
export function firewalldRows(status: string, direction: RuleDirection = 'in'): FirewallRow[] {
  const rows: FirewallRow[] = []
  for (const raw of status.split('\n')) {
    const line = raw.trim()
    if (line.startsWith('rule ')) {
      const prioritized = / priority="-10"(?= )/.test(line)
      const expression = prioritized ? line.replace(' priority="-10"','') : line
      const priorityNote = prioritized ? '优先级 -10' : ''
      const unrestricted = /^rule family="ipv4" (source|destination) address="([^"]+)" (accept|drop|reject)$/.exec(expression)
      if (unrestricted && unrestricted[1]===(direction==='out'?'destination':'source')) {
        rows.push({policy:unrestricted[3]==='accept'?'允许':unrestricted[3]==='drop'?'拒绝':'拒绝（回应）',protocol:'ALL',ports:'-1/-1',source:unrestricted[2],detail:priorityNote})
        continue
      }
      const simple = /^rule(?: family="(ipv4|ipv6)")?(?: (source|destination) address="([^"]+)")? port port="(\d+(?:-\d+)?)" protocol="(tcp|udp|sctp|dccp)" (accept|drop|reject)$/.exec(expression)
      if (!simple || (simple[2] && simple[2] !== (direction==='out'?'destination':'source'))) {
        rows.push({policy:'富规则', protocol:'—', ports:'—', source:'—', detail:line})
        continue
      }
      const [,family,,source,port,protocol,action] = simple
      rows.push({policy:action==='accept'?'允许':action==='reject'?'拒绝（回应）':'拒绝', protocol:protocolLabel(protocol.toUpperCase(),port),
        ports:portRange(port.replace('-',':')), ...(priorityNote?{detail:priorityNote}:{}), source:source || (family==='ipv4'?'0.0.0.0/0':family==='ipv6'?'::/0':'区域内任意')})
      continue
    }
    const field = /^(services|ports|protocols|source-ports|icmp-blocks|forward-ports):\s*(.*)$/.exec(line)
    if (!field || !field[2]) continue
    for (const value of field[2].split(/\s+/)) {
      const row = {policy:'允许', protocol:'—', ports:'—', source:'区域内任意', detail:''}
      if (field[1] === 'ports') {
        const [port,protocol] = value.split('/')
        row.ports = portRange(port.replace('-',':'))
        row.protocol = protocolLabel((protocol ?? '—').toUpperCase(), port)
      } else if (field[1] === 'services') {
        row.protocol = value
        row.detail = '服务'
      } else if (field[1] === 'protocols') {
        row.protocol = value.toUpperCase()
        row.ports = '-1/-1'
      } else {
        row.policy = {'source-ports':'允许来源端口','icmp-blocks':'ICMP 配置','forward-ports':'端口转发'}[field[1]] ?? field[1]
        row.detail = value
      }
      rows.push(row)
    }
  }
  return rows.map(row=>({...row,direction}))
}

export function firewalldOutboundRows(policies: string): FirewallRow[] {
  const rows: FirewallRow[] = []
  for (const block of policies.trim().split(/\n(?=\S)/)) {
    const ingress = /^\s*ingress-zones:[ \t]*(.*)$/m.exec(block)?.[1].trim().split(/\s+/)
    if (!ingress?.includes('HOST')) continue
    const name = block.split(/\s+/)[0]
    const zones = /^\s*egress-zones:[ \t]*(.*)$/m.exec(block)?.[1].trim()
    for (const row of firewalldRows(block,'out')) {
      rows.push({...row, detail:[row.detail, name+' → '+(zones || '未绑定区域')].filter(Boolean).join(' · ')})
    }
  }
  return rows
}

export function firewallZones(status: string) {
  return status.trim().split(/\n(?=\S)/).filter(Boolean).map(block=>({
    name:block.split(/\s+/)[0],
    interfaces:/^[ \t]*interfaces:[ \t]*(.*)$/m.exec(block)?.[1].trim() ?? '',
    status:block
  }))
}
