// Read-only checks for freshly recreated TermDesk SSH fixtures.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const fs = require('node:fs')
const net = require('node:net')
const { setTimeout: delay } = require('node:timers/promises')
const names = ['debian', 'ubuntu', 'rocky', 'centos', 'almalinux']
const withLogin = process.argv.includes('--password-stdin')
const password = withLogin ? fs.readFileSync(0, 'utf8').replace(/\r?\n$/, '') : undefined
if (withLogin && !password) throw Error('需要共用密码才能验收登录')

function banner(port) {
  return new Promise(resolve => {
    const sock = net.connect(port, '127.0.0.1')
    let data = ''
    const done = ok => { sock.destroy(); resolve(ok) }
    sock.setTimeout(3000)
    sock.on('data', b => { data += b; if (data.includes('\n')) done(/^SSH-2\.0-/.test(data)) })
    sock.on('error', () => done(false)).on('timeout', () => done(false)).on('close', () => done(false))
  })
}

async function verify(name, i) {
  const ctr = 'termdesk-ssh-lab-' + name + '-1'
  const port = 22221 + i
  const ufw = i < 2
  const ssh = ufw ? 'ssh.service' : 'sshd.service'
  const fw = ufw ? 'ufw.service' : 'firewalld.service'
  function run(...args) {
    return execFileSync('docker', ['exec', ctr, ...args], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  }
  const deadline = Date.now() + 90000
  for (;;) {
    try { if (run('systemctl', 'is-system-running') === 'running') break } catch {}
    if (Date.now() > deadline) throw Error('等待 systemd running 超时，请检查 docker logs 和 systemctl --failed')
    await delay(1000)
  }
  assert.equal(run('cat', '/proc/1/comm'), 'systemd')
  assert.equal(run('sh', '-ec', '. /etc/os-release; printf "%s" "$ID"'), name)
  for (const unit of [ssh, fw]) assert.equal(run('systemctl', 'is-active', unit), 'active', unit)
  const effective = run('/usr/sbin/sshd', '-T').split('\n')
  assert.deepEqual(effective.filter(x => x.startsWith('port ')), ['port ' + port])
  for (const setting of ['permitrootlogin yes', 'passwordauthentication yes']) assert.ok(effective.includes(setting), setting)
  run('sh', '-ec', 'test "$(getent shadow root | cut -d: -f2)" = "$(cat /run/secrets/root_password_hash)"')
  const subnet = run('ip', '-4', '-o', 'route', 'show', 'dev', 'eth0', 'scope', 'link').split(/\s+/)[0]
  const rules = [subnet, '192.0.2.10', '198.51.100.20', '203.0.113.64/28'].map(src => [src, String(port), 'tcp'])
  rules.push(['192.0.2.10','8443','tcp'], ['198.51.100.20','5353','udp'], ['192.0.2.10',String(port),'udp'], ['198.51.100.20',port+'-'+(port+1),'tcp'])
  if (ufw) {
    const status = run('env','LC_ALL=C','ufw','status').split('\n')
    assert.equal(status[0], 'Status: active')
    const actual = status.slice(4).map(s => s.trim().replace(/\s+/g, ' ')).filter(Boolean)
    assert.deepEqual(actual.sort(), rules.map(([src,p,proto]) => p.replace('-',':')+'/'+proto+' on eth0 ALLOW '+src).sort())
  } else {
    const expected = rules.map(([src,p,proto]) => 'rule family="ipv4" source address="'+src+'" port port="'+p+'" protocol="'+proto+'" accept').sort()
    for (const args of [[], ['--permanent']]) {
      assert.deepEqual(run('firewall-cmd', ...args, '--list-rich-rules').split('\n').sort(), expected)
      assert.ok(!run('firewall-cmd', ...args, '--list-services').split(/\s+/).includes('ssh'), '不应额外放行默认 SSH 服务')
    }
  }
  for (let n = 1; !(await banner(port)); n++) {
    assert.ok(n < 5, '初始端口无 SSH 响应')
    await delay(750)
  }
  assert.ok(!await banner(port + 10000), '迁移端口仍提供 SSH')
  if (withLogin) {
    const hostKey = run('cat','/etc/ssh/ssh_host_ed25519_key.pub').split(/\s+/)[1]
    const client = new (require('ssh2').Client)()
    try {
      await new Promise((resolve, reject) => {
        client.once('error',reject).once('ready', () => client.exec('id -u && cat /proc/sys/kernel/hostname', (err, stream) => {
          if (err) return reject(err)
          let result = ''
          stream.on('data', b => { result += b }).on('error',reject).on('close', code => {
            if (code === 0 && result.trim() === '0\n'+name+'-lab') resolve()
            else reject(Error('SSH 会话返回的身份或主机名不符'))
          })
        })).connect({ host:'127.0.0.1', port, username:'root', password, readyTimeout:8000,
          algorithms:{serverHostKey:['ssh-ed25519']}, hostVerifier:k => k.toString('base64') === hostKey })
      })
    } finally { client.end() }
  }
  console.log(name, port, 'systemd running, SSH active, 8 firewall rules OK' + (withLogin ? ', root login OK' : ''))
}

async function main() {
  for (const [i, name] of names.entries()) {
    try { await verify(name, i) }
    catch (err) { console.error(name + ': ' + err.message); process.exitCode = 1 }
  }
}
main().catch(err => { console.error(err.message); process.exitCode = 1 })
