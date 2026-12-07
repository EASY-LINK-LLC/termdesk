import importlib.util
import io
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


src = Path(__file__).resolve().parents[1] / 'src/main/ssh-port-firewall.py'
spec = importlib.util.spec_from_file_location('port_firewall', src)
fw = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fw)
OLD, NEW = 2222, 32000


class FirewallTests(unittest.TestCase):
    def ufw(self, ipv4, ipv6='', extra='', saved=None, default='deny'):
        chains = {'iptables': ('ufw-user-input', ipv4), 'ip6tables': ('ufw6-user-input', ipv6)}

        def command(binary, *args):
            if binary == 'ufw':
                return 'Status: active\nDefault: {} (incoming), allow (outgoing)'.format(default)
            self.assertEqual(args, ('-S',))
            chain, entries = chains[binary]
            return '-A INPUT -j {}\n'.format(chain) + entries + '\n' + extra

        def read(path):
            if path == '/etc/default/ufw':
                return io.StringIO('IPV6=yes')
            return io.StringIO(ipv6 if 'user6.rules' in path else ipv4 if saved is None else saved)

        with patch.object(fw, 'command', command), patch('builtins.open', read):
            return fw.ufw_plan(OLD, NEW)

    def test_ufw_source_interface_address_families_and_application(self):
        v4 = '-A ufw-user-input -i ens3 -p tcp -s 192.0.2.0/24 -d 198.51.100.1 --dport 2222 -j ACCEPT -m comment --comment dapp_OpenSSH'
        v6 = '-A ufw6-user-input -p tcp -s 2001:db8::/48 --dport 2222 -j ACCEPT'
        adds = [add for add, undo in self.ufw(v4, v6)]
        self.assertEqual(adds[0], 'ufw allow in on ens3 proto tcp from 192.0.2.0/24 to 198.51.100.1/32 port 32000'.split())
        self.assertEqual(adds[1], 'ufw allow in proto tcp from 2001:db8::/48 to ::/0 port 32000'.split())
        self.assertEqual(self.ufw(v4+'\n'+v4.replace('2222', '32000'), v6+'\n'+v6.replace('2222', '32000')), [])

    def test_ufw_default_allow_does_not_add_port_rules(self):
        self.assertEqual(self.ufw('-A ufw-user-input -p tcp --dport 32000 -j ACCEPT', default='allow'), [])

    def test_ufw_rejects_wider_grant_deny_and_unpersisted_rule(self):
        acl = '-A ufw-user-input -p tcp -s 192.0.2.0/24 --dport 2222 -j ACCEPT'
        for kwargs in [dict(ipv4=acl+'\n-A ufw-user-input -p tcp --dport 32000 -j ACCEPT'),
                       dict(ipv4=acl.replace('ACCEPT', 'DROP')), dict(ipv4=acl,saved=''),
                       dict(ipv4=acl,extra='-A INPUT -j company-acl\n-A company-acl -p tcp --dport 2222 -j DROP')]:
            with self.subTest(kwargs=kwargs), self.assertRaises(fw.PolicyError):
                self.ufw(**kwargs)

    def test_ufw_delete_by_full_rule_and_keep_shared_rules(self):
        def rule(**options):
            base = dict(action='allow',direction='in',forward=False,interface_in='',logtype='',
                        protocol='tcp',dport=str(OLD),dapp='',dst='0.0.0.0/0',
                        src='192.0.2.0/24',sapp='',sport='any')
            return SimpleNamespace(**dict(base, **options))
        candidates = [rule(interface_in='eth1',sport='1234'),
                      rule(dapp='OpenSSH',dst='::/0',src='::/0'),
                      rule(dapp='Shared'),rule(dapp='Shared',protocol='udp',dport='5353'),
                      rule(protocol='any'),rule(dport='2200:2300'),rule(action='deny'),
                      rule(forward=True),rule(direction='out'),rule(dport=str(NEW))]
        self.assertEqual(fw.ufw_rule_removals(candidates,OLD), [
            tuple('ufw delete allow in on eth1 proto tcp from 192.0.2.0/24 port 1234 to 0.0.0.0/0 port 2222'.split()),
            tuple('ufw delete allow in from ::/0 to ::/0 app OpenSSH'.split())])

    def setUp(self):
        fw.service.cache_clear()
        self.applied = []
        self.zones = {}
        for permanent in [False, True]:
            self.zones[permanent, 'office'] = ('', 'ssh', [])
            self.zones[permanent, 'public'] = ('', '', ['rule family="ipv4" source address="192.0.2.0/24" port port="2222" protocol="tcp" accept'])
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.journal = os.path.join(temp.name, 'undo.json')

    def firewall_cmd(self, binary, *args):
        self.assertEqual(binary,'firewall-cmd')
        option = args[-1]
        if option == '--get-default-zone':
            return 'public'
        if option == '--get-active-zones':
            return 'public\n  interfaces: ens3\noffice\n  sources: 198.51.100.0/24'
        if option == '--get-policies':
            return 'allow-host-ipv6'
        if option == '--info-policy=allow-host-ipv6':
            return 'allow-host-ipv6\n  target: CONTINUE\n  egress-zones: HOST\n  rich rules:\n    rule family="ipv6" icmp-type name="router-advertisement" accept'
        if option in ('--get-all-rules', '--get-all-passthroughs'):
            return ''
        if option == '--info-service=shared':
            return 'shared\n  ports: 2222/tcp 8443/tcp'
        if option == '--info-service=helper':
            return 'helper\n  ports: 2222/tcp\n  helpers: ftp'
        if option == '--info-service=ssh':
            return 'ssh\n  ports: 2222/tcp\n  destination:'
        zone = next(arg.split('=')[1] for arg in args if arg.startswith('--zone='))
        key = ('--permanent' in args, zone)
        ports, services, rich = self.zones[key]
        if option == '--list-all':
            return '{}\n  target: default\n  ports: {}\n  services: {}\n  rich rules:\n    {}'.format(zone,ports,services,'\n    '.join(rich))
        self.applied.append(args)
        action, value = option.split('=',1)
        if action.endswith('-port'):
            entries = ports.split()
            if action == '--add-port':
                entries.append(value)
            else:
                entries.remove(value)
            ports = ' '.join(entries)
        elif action == '--remove-service':
            services = ' '.join(s for s in services.split() if s != value)
        else:
            rich = rich+[value] if action == '--add-rich-rule' else [r for r in rich if r != value]
        self.zones[key] = ports, services, rich
        return 'success'

    def test_firewalld_runtime_then_permanent_idempotent(self):
        with patch.object(fw, 'command', self.firewall_cmd):
            fw.run('firewalld', OLD, NEW, 'prepare', self.journal)
            self.assertEqual(len(self.applied), 2)
            self.assertFalse(any('--permanent' in args for args in self.applied))
            self.assertIn(('--zone=office', '--add-port=32000/tcp'), self.applied)
            self.assertIn('source address="192.0.2.0/24" port port="32000"', self.applied[1][-1])
            fw.run('firewalld', OLD, NEW, 'finish', self.journal)
            self.assertEqual(sum('--permanent' in args for args in self.applied), 2)
            fw.run('firewalld', OLD, NEW, 'prepare', self.journal)
            self.assertEqual(len(self.applied), 4)

    def test_firewalld_detects_conflicts_before_writing(self):
        for value in [('32000/tcp', '', self.zones[True,'public'][2]), ('', '', []),
                      ('', '', ['rule family="ipv4" port port="2222" protocol="tcp" drop'])]:
            self.zones[True, 'public'] = value
            with self.subTest(value=value), patch.object(fw, 'command', self.firewall_cmd), self.assertRaises(fw.PolicyError):
                fw.run('firewalld', OLD, NEW, 'prepare', self.journal)
            self.assertEqual(self.applied, [])

    def test_retire_only_dedicated_firewalld_grants_and_resume_partial_cleanup(self):
        keep = ['rule family="ipv4" service name="shared" accept',
                'rule family="ipv4" port port="2222" protocol="udp" accept',
                'rule family="ipv4" port port="2222" protocol="tcp" reject',
                'rule family="ipv4" source-port port="2222" protocol="tcp" accept']
        remove = ['rule family="ipv4" source address="192.0.2.0/24" service name="ssh" accept',
                  'rule family="ipv4" port port="2222" protocol="tcp" accept']
        for permanent in [False, True]:
            self.zones[permanent,'office'] = ('2222/tcp 32000/tcp 2222/udp', 'ssh shared helper', keep + remove)
            self.zones[permanent,'public'] = ('2200-2300/tcp', '', [])
        def interrupted(*args):
            if '--permanent' in args and args[-1].startswith('--remove-service'):
                raise OSError()
            return self.firewall_cmd(*args)
        with patch.object(fw, 'command', interrupted), self.assertRaises(OSError):
            fw.run('firewalld',OLD,NEW,'retire',self.journal)
        with patch.object(fw, 'command', self.firewall_cmd):
            fw.run('firewalld',OLD,NEW,'retire',self.journal)
            count = len(self.applied)
            fw.run('firewalld',OLD,NEW,'retire',self.journal)
            self.assertEqual(len(self.applied),count)
        for permanent in [False, True]:
            self.assertEqual(self.zones[permanent,'office'], ('32000/tcp 2222/udp','shared helper',keep))
            self.assertEqual(self.zones[permanent,'public'], ('2200-2300/tcp','',[]))

    def test_rollback_only_reverts_successful_additions(self):
        def interrupted(*args):
            if args[-1].startswith('--add-rich-rule'):
                raise OSError()
            return self.firewall_cmd(*args)
        with patch.object(fw,'command',interrupted):
            with self.assertRaises(OSError):
                fw.run('firewalld', OLD, NEW, 'prepare', self.journal)
            fw.run('firewalld', OLD, NEW, 'undo', self.journal)
        self.assertEqual(self.applied, [('--zone=office','--add-port=32000/tcp'),('--zone=office','--remove-port=32000/tcp')])


if __name__ == '__main__':
    unittest.main()
