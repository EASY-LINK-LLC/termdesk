"""Run under the sshd migration lock. Only copy access we can account for."""
import functools
import ipaddress
import json
import os
import re
import shlex
import subprocess
import sys


class PolicyError(Exception):
    pass


def require(condition, message):
    if not condition:
        raise PolicyError(message)


def command(*args):
    # An administrator may have added the same rule after planning. Keep the
    # backend's duplicate response so rollback never claims an existing grant.
    adding = (args[:2] == ('ufw', 'allow') or args[-1].startswith('--add-'))
    return subprocess.check_output(args, universal_newlines=True,
                                   stderr=subprocess.STDOUT if adding else subprocess.DEVNULL).strip()


def contains(spec, port):
    for part in spec.split(","):
        bounds = re.split("[:-]", part)
        require(len(bounds) <= 2 and all(p.isdigit() for p in bounds), "无法识别防火墙端口范围")
        if int(bounds[0]) <= port <= int(bounds[-1]):
            return True
    return False


def missing(old, new):
    require(not new.difference(old), "新端口已存在与旧端口不同的放行范围，请先核对")
    return sorted(old.difference(new))


def ufw_access(rules, chain, reachable, anywhere, old, new):
    access = {old: set(), new: set()}
    for args in rules:
        if len(args) < 3 or args[0] != '-A':
            continue
        if args[1] != chain:
            # A custom pre-filter can qualify the apparent user allow rule.
            if args[1] in reachable and not ('-p' in args and args[args.index('-p')+1] == 'udp') and any(
                    flag in args and any(contains(args[args.index(flag)+1], p) for p in access)
                    for flag in ('--dport', '--dports', '--ports')):
                raise PolicyError('UFW 存在自定义前置端口规则，请人工核对')
            continue
        def value(flag, default=None):
            return args[args.index(flag)+1] if flag in args else default
        require('!' not in args, 'UFW 存在反向匹配规则，请人工核对')
        if value('-p', 'all') not in ('all', 'tcp'):
            continue
        dest = value('--dport', value('--dports'))
        ports = [p for p in access if dest is None or contains(dest, p)]
        if not ports:
            continue
        flags = {'-s', '-d', '-i', '-p', '-m', '--dport', '--dports', '--sport',
                 '--sports', '--comment', '-j'}
        require(len(args) % 2 == 0 and all(flag in flags for flag in args[2::2])
                and all(args[i+1] in ('tcp', 'multiport', 'comment') for i in range(2, len(args), 2) if args[i] == '-m')
                and value('-j') == 'ACCEPT', 'UFW 存在拒绝、限速或复杂匹配规则，请人工核对')
        scope = (value('-i', ''), str(ipaddress.ip_network(value('-s', anywhere), strict=False)),
                 value('--sport', value('--sports', '')), str(ipaddress.ip_network(value('-d', anywhere), strict=False)))
        for p in ports:
            access[p].add(scope)
    return access


def ufw_covers(grant, scope):
    def within(addr, network):
        addr = ipaddress.ip_network(addr, strict=False)
        network = ipaddress.ip_network(network, strict=False)
        return addr.network_address in network and addr.broadcast_address in network
    return ((not grant[0] or grant[0] == scope[0]) and within(scope[1], grant[1])
            and (not grant[2] or grant[2] == scope[2]) and within(scope[3], grant[3]))


def ufw_plan(old, new):
    default = re.search(r'^Default: (allow|deny|reject) \(incoming\)', command('ufw', 'status', 'verbose'), re.M)
    require(default, '无法确认 UFW 默认入站策略')
    plan = []
    permitted = False
    # Read expanded live rules, including the actual ports of application profiles.
    for binary, chain, anywhere in [('iptables', 'ufw-user-input', '0.0.0.0/0'),
                                    ('ip6tables', 'ufw6-user-input', '::/0')]:
        if binary == 'ip6tables':
            with open('/etc/default/ufw') as config:
                if re.search(r'(?mi)^IPV6=["\']?no["\']?\s*$', config.read()):
                    continue
        rules = [shlex.split(line) for line in command(binary, '-S').splitlines()]
        # Follow jumps from INPUT so a rule in a custom chain is not overlooked.
        reachable = {'INPUT'}
        previous = set()
        while previous != reachable:
            previous = reachable.copy()
            for args in rules:
                if args[:1] == ['-A'] and args[1] in reachable:
                    for flag in ('-j', '-g'):
                        if flag in args:
                            reachable.add(args[args.index(flag)+1])
        require(chain in reachable, '无法确认 UFW 入站规则链')
        access = ufw_access(rules, chain, reachable, anywhere, old, new)
        filename = 'user6.rules' if binary == 'ip6tables' else 'user.rules'
        with open(os.path.join('/etc/ufw', filename)) as saved:
            persisted = [shlex.split(line) for line in saved if line.startswith('-A ' + chain + ' ')]
        require(ufw_access(persisted, chain, set(), anywhere, old, new) == access,
                'UFW 当前与持久化规则不一致，请先核对')
        if default[1] == 'allow':
            permitted = True
            continue
        permitted |= bool(access[old])
        require(all(any(ufw_covers(grant, scope) for grant in access[old]) for scope in access[new]),
                '新端口已存在与旧端口不同的放行范围，请先核对')
        needed = [scope for scope in sorted(access[old]) if not any(ufw_covers(grant, scope) for grant in access[new])]
        for interface, source, sport, target in needed:
            rule = ['allow', 'in'] + (['on', interface] if interface else [])
            rule += ['proto', 'tcp', 'from', source] + (['port', sport] if sport else [])
            rule += ['to', target, 'port', str(new)]
            plan.append((['ufw'] + rule, ['ufw', 'delete'] + rule))
    require(permitted, 'UFW 未找到旧 SSH 端口的放行来源，请先核对规则')
    return plan


def fields(output):
    return dict(re.findall(r'^\s*([\w-]+):[ \t]*(.*)$', output, re.M))


@functools.lru_cache(None)
def service(config, name):
    return fields(command(*(config + ('--info-service=' + name,))))


def service_matches(config, name, port):
    info = service(config, name)
    require('ports' in info, '无法读取 firewalld 服务定义')
    require(not info.get('includes'), 'firewalld 服务包含嵌套定义，请人工核对')
    matched = 'tcp' in info.get('protocols', '').split() or any(proto == 'tcp' and contains(spec, port)
                  for spec, proto in (item.split('/') for item in info['ports'].split()))
    if matched:
        require(not info.get('destination'), 'firewalld 服务限制了目标地址，请人工核对')
    return matched


def zone_access(config, output, port, new):
    data = fields(output)
    require(all(k in data for k in ('target', 'ports', 'services'))
            and 'rich rules:' in output, '无法读取 firewalld zone 配置')
    require(not data.get('forward-ports'), 'firewalld zone 含端口转发，请人工核对')
    broad = data['target'] == 'ACCEPT' or 'tcp' in data.get('protocols', '').split()
    broad |= any(proto == 'tcp' and contains(spec, port)
                 for spec, proto in (item.split('/') for item in data['ports'].split()))
    broad |= any(service_matches(config, name, port) for name in data['services'].split())
    result = set()
    for rule in output.split('rich rules:', 1)[1].strip().splitlines():
        rule = rule.strip()
        require('source-port ' not in rule and 'forward-port ' not in rule,
                'firewalld 含来源端口匹配或转发，请人工核对')
        element = re.search(r'\bport port="([0-9-]+)" protocol="([^"]+)"', rule)
        named = re.search(r'\bservice name="([^"]+)"', rule)
        if element and (element[2] != 'tcp' or not contains(element[1], port)):
            continue
        if named and not service_matches(config, named[1], port):
            continue
        require(rule.endswith(' accept') and (element or named) and ' limit ' not in rule,
                'firewalld 存在复杂 rich rule，请人工核对')
        match = element or named
        result.add('--add-rich-rule=' + rule[:match.start()] +
                   'port port="{}" protocol="tcp"'.format(new) + rule[match.end():])
    return {'--add-port={}/tcp'.format(new)} if broad else result


def active_zones():
    active = {line.split()[0] for line in command('firewall-cmd', '--get-active-zones').splitlines()
              if line and not line[0].isspace()}
    active.add(command('firewall-cmd', '--get-default-zone'))
    return sorted(active)


def firewalld_plan(old, new):
    command_name = ('firewall-cmd',)
    active = active_zones()
    plan = []
    runtime = {}
    for config in (command_name, command_name + ('--permanent',)):
        require(not command(*(config + ('--direct', '--get-all-rules')))
                and not command(*(config + ('--direct', '--get-all-passthroughs'))),
                'firewalld 存在 direct 规则，请人工核对')
        # Older firewalld releases predate policies. Fail closed on other errors.
        try:
            policies = command(*(config + ('--get-policies',))).split()
        except subprocess.CalledProcessError as error:
            if error.returncode != 2:
                raise
            policies = []
        for policy in policies:
            output = command(*(config + ('--info-policy=' + policy,)))
            data = fields(output)
            require('egress-zones' in data, '无法读取 firewalld policy')
            if 'HOST' not in data['egress-zones'].split():
                continue
            # The stock allow-host-ipv6 policy permits ICMPv6. Inspect its
            # contents as administrators can change policies with default names.
            rules = output.partition('rich rules:')[2].strip().splitlines()
            require(data.get('target') == 'CONTINUE' and not any(data.get(k) for k in
                    ('ports', 'services', 'protocols', 'source-ports', 'forward-ports'))
                    and all(' icmp-type ' in rule for rule in rules),
                    'firewalld 存在影响主机入站的 policy，请人工核对')
        permitted = False
        for zone in active:
            output = command(*(config + ('--zone=' + zone, '--list-all')))
            before = zone_access(config, output, old, new)
            if '--permanent' in config:
                require(runtime[zone] == before, 'firewalld 旧端口的运行时与永久放行范围不一致，请先核对')
            else:
                runtime[zone] = before
            after = zone_access(config, output, new, new)
            permitted |= bool(before)
            # A zone-wide grant already covers narrower rich accepts.
            broad = '--add-port={}/tcp'.format(new)
            needed = ([] if broad in after else [broad]) if broad in before else missing(before, after)
            for item in needed:
                prefix = list(config) + ['--zone=' + zone]
                plan.append((prefix + [item], prefix + [item.replace('--add-', '--remove-', 1)]))
        require(permitted, 'firewalld 的活动 zone 中缺少旧端口的运行时或永久放行规则')
    return plan


def ufw_rule_removals(rules, old):
    # UFW can expand one application rule into multiple destination ports or
    # protocols. Group every expansion before deciding to delete the original.
    groups = {}
    for rule in rules:
        if rule.action != 'allow' or rule.direction != 'in' or rule.forward:
            continue
        args = ['ufw', 'delete', 'allow', 'in']
        if rule.interface_in:
            args += ['on', rule.interface_in]
        if rule.logtype:
            args.append(rule.logtype)
        if not rule.dapp and not rule.sapp:
            if rule.protocol != 'tcp' or rule.dport != str(old):
                continue
            args += ['proto', 'tcp']
        for direction, addr, app, port in [('from', rule.src, rule.sapp, rule.sport),
                                           ('to', rule.dst, rule.dapp, rule.dport)]:
            # Even an unrestricted address must identify the original IP family.
            args += [direction, addr]
            if app:
                args += ['app', app]
            elif port != 'any':
                args += ['port', port]
        key = tuple(args)
        groups[key] = groups.get(key, True) and rule.protocol == 'tcp' and rule.dport == str(old)
    return [args for args, dedicated in groups.items() if dedicated]


def ufw_removals(old):
    # Use UFW's own rule reader to retain application identity and direction.
    import gettext
    from ufw.frontend import UFWFrontend
    gettext.install('ufw')
    backend = UFWFrontend(False).backend
    rules = backend.get_rules_ipv4()
    if backend.use_ipv6():
        rules = rules + backend.get_rules_ipv6()
    return ufw_rule_removals(rules, old)


def dedicated_service(config, name, port):
    data = service(config, name)
    return (data.get('ports', '').split() == [port] and not any(data.get(key) for key in
            ('protocols', 'source-ports', 'includes', 'modules', 'helpers')))


def firewalld_removals(old):
    port = '{}/tcp'.format(old)
    zones = active_zones()
    removals = []
    for config in [('firewall-cmd',), ('firewall-cmd', '--permanent')]:
        for zone in zones:
            prefix = config + ('--zone=' + zone,)
            output = command(*(prefix + ('--list-all',)))
            data = fields(output)
            require('ports' in data and 'services' in data and 'rich rules:' in output,
                    '无法读取 firewalld zone 配置')
            if port in data['ports'].split():
                removals.append(prefix + ('--remove-port=' + port,))
            for name in data['services'].split():
                if dedicated_service(config, name, port):
                    removals.append(prefix + ('--remove-service=' + name,))
            for line in output.partition('rich rules:')[2].strip().splitlines():
                rule = line.strip()
                tokens = shlex.split(rule)
                if tokens[:1] != ['rule'] or tokens[-1:] != ['accept']:
                    continue
                if 'port' in tokens:
                    start = tokens.index('port') + 1
                    exact = set(tokens[start:start+2]) == {'port=' + str(old), 'protocol=tcp'}
                elif 'service' in tokens:
                    start = tokens.index('service') + 1
                    exact = (start < len(tokens) and tokens[start].startswith('name=') and
                             dedicated_service(config, tokens[start][5:], port))
                else:
                    exact = False
                if exact:
                    removals.append(prefix + ('--remove-rich-rule=' + rule,))
    return removals


def run(manager, old, new, mode, journal):
    if mode == 'retire':
        list_rules = ufw_removals if manager == 'ufw' else firewalld_removals
        for args in list_rules(old):
            command(*args)
        service.cache_clear()
        require(not list_rules(old), '旧端口仍有专用放行规则，请核对后重试')
        return
    if mode == 'undo':
        if os.path.exists(journal):
            with open(journal) as f:
                failed = False
                for args in reversed(json.load(f)):
                    try:
                        command(*args)
                    except (OSError, subprocess.SubprocessError):
                        failed = True
                require(not failed, '部分防火墙规则回滚失败')
        return
    plan = ufw_plan(old, new) if manager == 'ufw' else firewalld_plan(old, new)
    if mode == 'prepare':
        plan = [(add, remove) for add, remove in plan if '--permanent' not in add]
    else:
        require(all('--permanent' in add for add, remove in plan),
                '防火墙规则已变化，请恢复新端口的放行范围后重试')
    undo = []
    for add, remove in plan:
        result = command(*add)
        if 'ALREADY_ENABLED' in result or 'Skipping adding existing rule' in result:
            continue
        undo.append(remove)
        with open(journal, 'w') as f:
            json.dump(undo, f)


if __name__ == '__main__':
    try:
        manager, old, new, mode, journal = sys.argv[1:]
        run(manager, int(old), int(new), mode, journal)
    except PolicyError as error:
        sys.stdout.buffer.write(str(error).encode('utf-8'))
        sys.exit(46)
    except (ValueError, OSError, ImportError, IndexError, KeyError, subprocess.SubprocessError):
        sys.stdout.buffer.write('无法读取或更新防火墙规则，请检查服务和规则后重试'.encode('utf-8'))
        sys.exit(46)
