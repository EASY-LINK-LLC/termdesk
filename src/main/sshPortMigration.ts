import { SshLogin } from './sshLogin'
import { forwardSocket } from './sshJump'
import socketScript from './ssh-port-socket.sh?raw'
import firewallScript from './ssh-port-firewall.py?raw'
import { randomInt } from 'node:crypto'
import { BaseAgent, Client, type IdentityCallback, type ParsedKey, type SignCallback, type SigningRequestOptions, type ConnectConfig } from 'ssh2'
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
  if command -v ss >/dev/null && sockets=$(ss -H -ltn "sport = :$1" 2>/dev/null); then
    [ -n "$sockets" ]
  else
    [ -r /proc/net/tcp ] || exit 41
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
label_added=no
socket_created=no
socket_changed=no
config_changed=no
stage=
firewall() {
  "$python" -I "$tmp/firewall.py" "$manager" "$old" "$new" "$1" "$tmp/undo.json"
}
cleanup() {
  code=$?
  trap - EXIT
  if [ "$code" != 0 ] && [ "$config_changed" = yes ]; then
    mv -f "$tmp/original" "$config" || code=45
    restore_socket || code=45
    reload "$tmp/before" || code=45
  elif [ "$code" != 0 ] && [ "$socket_changed" = yes ]; then
    restore_socket || code=45
  fi
  if [ "$code" != 0 ] && [ -f "$tmp/undo.json" ]; then
    firewall undo || code=47
  fi
  if [ "$label_added" = yes ] && [ "$code" != 0 ]; then
    semanage port -d -p tcp "$new" >/dev/null || code=51
  fi
  if [ -n "$stage" ]; then rm -f "$stage"; fi
  if [ "$socket_created" = yes ]; then rmdir "$socket_dir" 2>/dev/null || :; fi
  rm -f "$tmp"/*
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
target=
` + socketScript + String.raw`
[ "$ports" = "$old" ] || [ "$ports" = "$both" ] || exit 41
if [ "$ports" = "$old" ] && listens "$new"; then exit 42; fi
[ "$final" = 0 ] || [ "$ports" = "$both" ] || exit 41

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
# EL systems may enforce a port type independently of firewalld. Never
# reassign a service's label or remove an existing ssh_port_t mapping.
if [ -e /sys/fs/selinux/enforce ] || { command -v getenforce >/dev/null && [ "$(getenforce)" != Disabled ]; }; then
  command -v semanage >/dev/null || exit 49
  labels=$(semanage port -l) || exit 50
  type=$(printf '%s\n' "$labels" | awk -v port="$new" '
    $2 == "tcp" {
      for (i=3; i<=NF; i++) {
        sub(/,$/, "", $i)
        n=split($i,r,"-")
        if (port >= r[1]+0 && port <= r[n]+0) {
          if ($1=="ssh_port_t") ssh=1
          else if ($1 !~ /^(unreserved_port_t|port_t|ephemeral_port_t)$/) conflict=1
        }
      }
    }
    END { print conflict ? "conflict" : ssh ? "ssh" : "free" }')
  case "$type" in
    ssh) ;;
    free) semanage port -a -t ssh_port_t -p tcp "$new" >/dev/null || exit 50
          label_added=yes ;;
    *) exit 50 ;;
  esac
fi
if [ -n "$manager" ]; then
  if [ "$final" = 0 ]; then firewall prepare; else firewall finish; fi
fi
original_hash=$(sha256sum < "$tmp/original")
current_hash=$(sha256sum < "$config")
[ "$original_hash" = "$current_hash" ] || exit 41
install_socket
mv -f "$tmp/next" "$config" || exit 41
config_changed=yes
if reload "$target"; then
  for attempt in 1 2 3 4 5 6 7 8 9 10; do
    if listens "$new"; then
      if [ "$final" = 0 ] && listens "$old"; then exit 0; fi
      if [ "$final" = 1 ] && ! listens "$old"; then
        # A firewall cleanup retry must not reopen the previous SSH port.
        config_changed=no
        socket_changed=no
        label_added=no
        retire_firewall
        exit 0
      fi
    fi
    sleep 0.2
  done
fi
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

export async function probeSshPort(host:Host, port:number, username:string, publicKey:string, hostKey:Buffer,parent?:Client):Promise<void> {
  const sock=parent?await forwardSocket(parent,host.address,port):undefined
  return new Promise((resolve,reject)=>{
    const client = new Client()
    let settled = false
    const login=new SshLogin('agent')
    const finish = (success:boolean,reason=login.failure()) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      client.destroy()
      if (success) resolve()
      else reject(new Error(reason))
    }
    const timer = setTimeout(()=>finish(false,'SSH 公钥检查超时，请检查网络和 SSH 服务'),10000)
    const agent = new PublicKeyProbe(Buffer.from(publicKey.split(' ')[1],'base64'),()=>finish(true))
    client.on('error',error=>finish(false,login.failure(error))).once('close',()=>finish(false))
      .once('ready',()=>finish(false,'服务器未要求验证所选公钥，无法确认登录方式'))
    try {
      client.connect({sock,host:host.address,port,username,agent,authHandler:login.next,hostVerifier:login.pin(hostKey),readyTimeout:9000})
    } catch { sock?.destroy();finish(false,'无法解析所选 SSH 公钥，请检查密钥格式') }
  })
}

// A PK_OK probe verifies backup keys without requiring every physical device.
// Retiring the old listener additionally requires USERAUTH_SUCCESS on a new connection.
export async function authenticateSshPort(host:Host,port:number,username:string,hostKey:Buffer,auth:FidoAgent | {privateKey:string;passphrase?:string} | {password:string},signal:AbortSignal, verifyAdmin?:{agent:BaseAgent; ready:()=>void},parent?:Client) {
  const client = new Client()
  const agent = 'nextAuthentication' in auth ? auth : undefined
  if(agent?.selectedIdentity.remoteRoute){
    if(verifyAdmin)throw new Error('远程登录钥匙不支持 sudo 提权验证')
    if(port!==host.port)throw new Error('远程登录钥匙不支持 SSH 端口迁移验证')
  }
  const cancel = () => client.destroy()
  signal.throwIfAborted()
  signal.addEventListener('abort',cancel,{once:true})
  try {
    const sock=parent?await forwardSocket(parent,host.address,port,signal):undefined
    await new Promise<void>((resolve,reject)=>{
      const login=new SshLogin(agent?'agent':'password' in auth?'password':'publickey',agent)
      const fail = (error?:Error) => reject(new Error(signal.aborted?'已取消 SSH 验证':login.failure(error)))
      client.once('ready',resolve).on('error',fail).once('close',()=>fail())
      const options:ConnectConfig={sock,host:host.address,port,username,
        ...login.remoteProof({address:host.address,port,username,mode:'terminal'},()=>hostKey),
        ...('password' in auth || 'privateKey' in auth ? auth : {agent:auth}),
        authHandler:login.next,hostVerifier:login.pin(hostKey),readyTimeout:120000}
      if(verifyAdmin){options.agentForward=true;options.agent=verifyAdmin.agent}
      try { client.connect(options) }
      catch { sock?.destroy();reject(new Error('privateKey' in auth?'无法读取登录私钥，请检查私钥格式和口令':'无法启动 SSH 验证，请检查连接参数')) }
    })
    if(verifyAdmin){
      signal.throwIfAborted()
      verifyAdmin.ready()
      await new Promise<void>((resolve,reject)=>{
        const fail=()=>reject(new Error('新账号未通过 sudo 提权验证，请检查代理转发和提权配置'))
        const timer=setTimeout(fail,110000)
        const end=()=>{clearTimeout(timer);fail()}
        client.once('close',end)
        client.exec("sudo -k -S -p '' -- /usr/bin/id -u",(error,channel)=>{
          if(error)return end()
          let output=''
          channel.stderr.resume()
          channel.on('data',(chunk:Buffer)=>{if(output.length<64)output+=chunk.toString()})
          channel.once('error',end).once('close',(code:number)=>{
            clearTimeout(timer)
            client.off('close',end)
            if(code===0 && output.trim()==='0')resolve()
            else fail()
          })
          channel.end()
        })
      })
    }
  } finally {
    signal.removeEventListener('abort',cancel)
    client.destroy()
    agent?.cancel()
  }
}
