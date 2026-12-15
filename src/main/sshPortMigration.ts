import firewallScript from './ssh-port-firewall.py?raw'
import { randomInt } from 'node:crypto'
import { BaseAgent, Client, type IdentityCallback, type ParsedKey, type SignCallback, type SigningRequestOptions } from 'ssh2'
import type { FidoAgent } from './fidoAgent'
import type { Host } from '../shared/model'

export function randomSshPort(current: number) {
  let port: number
  do { port = randomInt(20000, 60000) } while (port === current)
  return port
}

// Change only the current listener. Retain explicit bind addresses and unrelated sshd settings.
// The remote SSH_CONNECTION identifies the server-side port even behind port forwarding.
export function portCommand(port: number, finalize: boolean) {
  if (!Number.isInteger(port) || port < 20000 || port >= 60000) throw new Error('随机 SSH 端口无效')
  const writeFirewallScript = `cat > "$tmp/firewall.py" <<'TERMDESK_FIREWALL'\n${firewallScript}\nTERMDESK_FIREWALL`
  return `new=${port}
final=${finalize ? 1 : 0}
` + String.raw`
set -eu
umask 077
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
[ "$(id -u)" = 0 ]
set -- $SSH_CONNECTION
[ "$#" = 4 ] || exit 41
old=$4
case "$old" in ''|*[!0-9]*) exit 41;; esac
[ "$old" != "$new" ] || exit 42
exec 9>/run/termdesk-sshd-port.lock
flock -n 9 || exit 41
config=/etc/ssh/sshd_config
[ -f "$config" ] && [ ! -L "$config" ] || exit 41
sshd -t
listens() {
  if command -v ss >/dev/null; then
    sockets=$(ss -H -ltn "sport = :$1") || exit 41
    [ -n "$sockets" ]
  else
    set -- "$(printf '%04X' "$1")" /proc/net/tcp
    if [ -r /proc/net/tcp6 ]; then set -- "$@" /proc/net/tcp6; fi
    port_hex=$1
    shift
    rc=0
    awk -v p="$port_hex" '$4=="0A" && $2 ~ (":" p "$") {found=1} END {exit !found}' "$@" || rc=$?
    [ "$rc" -le 1 ] || exit 41
    [ "$rc" = 0 ]
  fi
}
command -v ss >/dev/null || [ -r /proc/net/tcp ] || exit 41
effective=$(sshd -T)
ports=$(printf '%s\n' "$effective" | awk '$1=="port"{print $2}' | sort -nu | xargs)
both=$(printf '%s\n' "$old" "$new" | sort -nu | xargs)
tmp=$(mktemp -d /etc/ssh/.termdesk-port.XXXXXXXX)
manager=
firewall() {
  "$python" -I "$tmp/firewall.py" "$manager" "$old" "$new" "$1" "$tmp/undo.json"
}
cleanup() {
  code=$?
  trap - EXIT
  if [ "$code" != 0 ] && [ -f "$tmp/undo.json" ]; then
    firewall undo || code=47
  fi
  rm -f "$tmp/original" "$tmp/next" "$tmp/final" "$tmp/undo.json" "$tmp/firewall.py"
  rmdir "$tmp"
  exit "$code"
}
trap cleanup EXIT
export LC_ALL=C
if command -v ufw >/dev/null; then
  ufw_status=$(ufw status) || exit 46
  case "$ufw_status" in 'Status: active'*) manager=ufw ;; 'Status: inactive') ;; *) exit 46 ;; esac
fi
if command -v firewall-cmd >/dev/null; then
  rc=0
  firewalld_state=$(firewall-cmd --state 2>&1) || rc=$?
  case "$rc:$firewalld_state" in
    0:running) [ -z "$manager" ] || { echo 'UFW 与 firewalld 同时启用，请人工核对'; exit 46; }; manager=firewalld ;;
    252:*) ;;
    *) exit 46 ;;
  esac
fi
if [ -n "$manager" ]; then
  python=$(command -v python3 || true)
  [ -n "$python" ] || python=/usr/libexec/platform-python
  [ -x "$python" ] || { echo '检查防火墙需要服务器上的 Python 3'; exit 46; }
` + writeFirewallScript + String.raw`
fi
retire_firewall() {
  # The new permanent grant is now committed, including if cleanup needs a retry.
  rm -f "$tmp/undo.json"
  if [ -n "$manager" ]; then firewall retire || exit 48; fi
}
if [ "$ports" = "$new" ] && [ "$final" = 1 ] && listens "$new" && ! listens "$old"; then retire_firewall; exit 0; fi
[ "$ports" = "$old" ] || [ "$ports" = "$both" ] || exit 41
if [ "$ports" = "$old" ] && listens "$new"; then exit 42; fi
[ "$final" = 0 ] || [ "$ports" = "$both" ] || exit 41

# Reload the listener only. Socket activation needs the OpenSSH port generator.
unit=
socket=
pid=
active() { [ -d /run/systemd/system ] && systemctl is-active --quiet "$1"; }
if active ssh.socket; then
  [ -x /usr/lib/systemd/system-generators/sshd-socket-generator ] || exit 43
  [ "$(systemctl show -p KillMode --value ssh.service)" = process ] || exit 43
  socket=ssh.socket
elif active sshd.service; then unit=sshd.service
elif active ssh.service; then unit=ssh.service
else
  pidfile=$(printf '%s\n' "$effective" | awk '$1=="pidfile"{print $2}')
  pid=$(cat "$pidfile")
  case "$pid" in ''|*[!0-9]*) exit 43;; esac
  [ "$pid" -gt 0 ] && [ "$(readlink -f "/proc/$pid/exe")" = "$(command -v sshd | xargs readlink -f)" ] || exit 43
fi
reload() {
  if [ -n "$socket" ]; then systemctl daemon-reload && systemctl restart ssh.socket ssh.service
  elif [ -n "$unit" ]; then systemctl reload "$unit"
  else kill -HUP "$pid"; fi
}
cp --preserve=all "$config" "$tmp/original"
cp --preserve=all "$config" "$tmp/next"
{
  if [ "$final" = 0 ]; then printf 'Port %s\n' "$old"; fi
  printf 'Port %s\n' "$new"
  awk 'tolower($0) !~ /^[[:space:]]*port([[:space:]]|=)/' "$config"
} > "$tmp/next"
sshd -t -f "$tmp/next"
next=$(sshd -T -f "$tmp/next")
expected=$both
if [ "$final" = 1 ]; then expected=$new; fi
[ "$(printf '%s\n' "$next" | awk '$1=="port"{print $2}' | sort -nu | xargs)" = "$expected" ] || exit 41
[ "$(printf '%s\n' "$next" | awk '$1=="listenaddress"{p=$2;sub(/^.*:/,"",p);print p}' | sort -nu | xargs)" = "$expected" ] || exit 41
if [ "$final" = 0 ]; then
  # Check that drop-ins will also permit retiring the old listener.
  sed '1d' "$tmp/next" > "$tmp/final"
  candidate=$(sshd -T -f "$tmp/final")
  rm -f "$tmp/final"
  [ "$(printf '%s\n' "$candidate" | awk '$1=="port"{print $2}' | sort -nu | xargs)" = "$new" ] || exit 41
  [ "$(printf '%s\n' "$candidate" | awk '$1=="listenaddress"{p=$2;sub(/^.*:/,"",p);print p}' | sort -nu | xargs)" = "$new" ] || exit 41
fi
if [ -n "$manager" ]; then
  if [ "$final" = 0 ]; then firewall prepare; else firewall finish; fi
fi
original_hash=$(sha256sum < "$tmp/original")
current_hash=$(sha256sum < "$config")
[ "$original_hash" = "$current_hash" ] || exit 41
mv -f "$tmp/next" "$config"
if reload; then
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if listens "$new"; then
      if [ "$final" = 0 ] && listens "$old"; then exit 0; fi
      if [ "$final" = 1 ] && ! listens "$old"; then retire_firewall; exit 0; fi
    fi
    sleep 0.2
  done
fi
mv -f "$tmp/original" "$config"
reload || exit 45
exit 44
`
}

// ssh2 asks the agent to sign only after PK_OK. End the probe at that point.
class PublicKeyProbe extends BaseAgent {
  constructor(private readonly blob:Buffer, private readonly accepted:()=>void) { super() }
  getIdentities(callback:IdentityCallback) { callback(null,[this.blob]) }
  sign(key:ParsedKey|string|Buffer,_data:Buffer,options:SigningRequestOptions|SignCallback,cb?:SignCallback) {
    const done = typeof options === 'function' ? options : cb!
    if (typeof key === 'object' && !Buffer.isBuffer(key) && key.getPublicSSH().equals(this.blob)) this.accepted()
    done(new Error('SSH 公钥检查已结束'))
  }
  getStream?: BaseAgent['getStream']
}

export function probeSshPort(host:Host, port:number, username:string, publicKey:string, hostKey:Buffer):Promise<void> {
  return new Promise((resolve,reject)=>{
    const client = new Client()
    let settled = false
    const finish = (success:boolean) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      client.destroy()
      if (success) resolve()
      else reject(new Error('新端口未通过 SSH 验证，请检查端口映射、防火墙和账号公钥后重试'))
    }
    const timer = setTimeout(()=>finish(false),10000)
    const agent = new PublicKeyProbe(Buffer.from(publicKey.split(' ')[1],'base64'),()=>finish(true))
    client.on('error',()=>finish(false)).once('close',()=>finish(false))
    try {
      client.connect({host:host.address,port,username,agent,authHandler:['agent'],hostVerifier:(key:Buffer)=>key.equals(hostKey),readyTimeout:9000})
    } catch { finish(false) }
  })
}

// A PK_OK probe verifies backup keys without requiring every physical device.
// Retiring the old listener additionally requires USERAUTH_SUCCESS on a new connection.
export async function authenticateSshPort(host:Host,port:number,username:string,hostKey:Buffer,auth:FidoAgent | {privateKey:string;passphrase?:string} | {password:string},signal:AbortSignal) {
  const client = new Client()
  const agent = 'nextAuthentication' in auth ? auth : undefined
  const cancel = () => client.destroy()
  signal.throwIfAborted()
  signal.addEventListener('abort',cancel,{once:true})
  try {
    await new Promise<void>((resolve,reject)=>{
      const fail = () => reject(new Error('新端口登录失败或已取消，请核对登录策略与所选凭据后重试'))
      client.once('ready',resolve).on('error',fail).once('close',fail)
      client.connect({host:host.address,port,username,
        ...('password' in auth ? {password:auth.password,authHandler:['password' as const]} :
          'privateKey' in auth ? {...auth,authHandler:['publickey' as const]} : {agent:auth,authHandler:auth.nextAuthentication.bind(auth)}),
        hostVerifier:(key:Buffer)=>key.equals(hostKey),readyTimeout:120000})
    })
  } finally {
    signal.removeEventListener('abort',cancel)
    client.destroy()
    agent?.cancel()
  }
}
