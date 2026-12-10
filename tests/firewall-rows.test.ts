import { describe, expect, it } from 'vitest'
import { firewalldOutboundRows, firewalldRows, templateRow, ufwRows } from '../src/shared/firewallRows'

describe('firewall rule tables', () => {
  it('reads UFW rules in order and preserves ranges, interfaces and CIDRs', () => {
    const rows = ufwRows('Status: active\nTo  Action  From\n8443/tcp on eth0  ALLOW IN  192.0.2.10\n22222:22223/tcp on eth0  DENY IN  198.51.100.0/24\n5353/udp on eth0  ALLOW  Anywhere')
    expect(rows).toEqual([
      {direction:'in', policy:'允许', protocol:'TCP', ports:'8443', source:'192.0.2.10', detail:'eth0'},
      {direction:'in', policy:'拒绝', protocol:'TCP', ports:'22222/22223', source:'198.51.100.0/24', detail:'eth0'},
      {direction:'in', policy:'允许', protocol:'UDP', ports:'5353', source:'0.0.0.0/0', detail:'eth0'}
    ])
  })
  it('distinguishes unrestricted, ICMP, service and unknown profile rules', () => {
    const rows = ufwRows('Anywhere (v6)  DENY OUT  Anywhere (v6)\nAnywhere/icmp  ALLOW IN  127.0.0.1/24\n22/tcp (OpenSSH)  LIMIT IN  Anywhere\nCustom Profile  REJECT FWD  203.0.113.1 # keep')
    expect(rows[0]).toEqual({policy:'拒绝', protocol:'ALL', ports:'-1/-1', source:'::/0', direction:'out', detail:''})
    expect(rows[1]).toMatchObject({protocol:'ICMP', ports:'-1/-1', source:'127.0.0.1/24'})
    expect(rows[2]).toMatchObject({policy:'限速', protocol:'SSH (TCP)', ports:'22', detail:'OpenSSH'})
    expect(rows[3]).toMatchObject({policy:'拒绝（回应）', ports:'—', direction:'forward', detail:'Custom Profile · keep'})
    expect(ufwRows('Status: inactive')).toEqual([])
  })
  it.each([[22,'SSH'],[80,'HTTP'],[443,'HTTPS']] as const)('uses the same labels for templates and live TCP port %i', (port, label) => {
    const row = templateRow({action:'allow', protocol:'tcp', port, source:'0.0.0.0/0', note:''})
    expect(row).toEqual(ufwRows(port+'/tcp  ALLOW  Anywhere')[0])
    expect(row.protocol).toBe(label+' (TCP)')
    expect(row.ports).toBe(String(port))
    expect(templateRow({action:'deny', protocol:'udp', port,source:'192.0.2.0/24',note:'测试'})).toMatchObject({policy:'拒绝',protocol:'UDP',detail:'测试'})
  })
})

it('shows firewalld default-zone services and rich rules without widening their scope', () => {
  const rows = firewalldRows(`public (active)
  target: default
  services: cockpit dhcpv6-client
  ports: 80/tcp
  protocols: icmp
  rich rules:
    rule family="ipv4" source address="198.51.100.20" port port="22223-22224" protocol="tcp" accept
    rule family="ipv4" source address="192.0.2.10" port port="5353" protocol="udp" drop
    rule family="ipv6" source NOT address="2001:db8::/32" log prefix="audit" reject`)
  expect(rows.map(row=>row.protocol)).toEqual(['cockpit','dhcpv6-client','HTTP (TCP)','ICMP','TCP','UDP','—'])
  expect(rows[4]).toMatchObject({ports:'22223/22224',source:'198.51.100.20',policy:'允许'})
  expect(rows[5]).toMatchObject({ports:'5353',source:'192.0.2.10',policy:'拒绝'})
  expect(rows[6].detail).toContain('source NOT address=')
})

it('distinguishes egress destinations from local interfaces and unrelated firewalld policies', () => {
  const [ufw] = ufwRows('198.51.100.0/24 53/udp  DENY OUT  Anywhere on eth0')
  expect(ufw).toMatchObject({direction:'out', policy:'拒绝', ports:'53', source:'198.51.100.0/24'})
  expect(ufw.detail).toContain('eth0')
  const policies = `td-host-out (active)
  ingress-zones: HOST
  egress-zones: ANY
  rich rules:
    rule family="ipv4" destination address="192.0.2.10" port port="443" protocol="tcp" accept
other
  ingress-zones: public
  egress-zones: HOST
  ports: 123/udp`
  expect(firewalldOutboundRows(policies)).toEqual([
    {direction:'out', policy:'允许', ports:'443', protocol:'HTTPS (TCP)', source:'192.0.2.10', detail:'td-host-out → ANY'}
  ])
})
