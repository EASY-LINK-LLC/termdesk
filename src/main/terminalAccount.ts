import accountKeysProgram from './account-keys.py?raw'
import type { AccountKeySnapshot, AccountKeyChange } from '../shared/linuxAccount'
import { createHash, randomUUID } from 'node:crypto'
import type { Client, ClientChannel } from 'ssh2'
import { validLinuxUsername } from '../shared/linuxAccount'
import { validAccountPublicKey, execute, installKeyCommand } from './linuxAccount'
import { suSetup, sudoSetup } from './sudoSetup'
import inheritAdminKeys from './inherit-admin-keys.sh?raw'
import shellUid from './terminal-shell-uid.sh?raw'

// A reply must be on its own line. The echoed printf command contains %s,
// so even a terminal with local echo cannot satisfy the check.
function terminalReply(channel: ClientChannel, command: string, timeout: number, signal?:AbortSignal, ready?:()=>void) {
  signal?.throwIfAborted()
  const tag = 'TD_' + randomUUID().replaceAll('-', '')
  const reply = new RegExp('[\\r\\n]' + tag + ':(\\d{1,10})\\r?\\n')
  return new Promise<number>((resolve, reject) => {
    let tail = ''
    const finish = (error?: Error, value?: number) => {
      signal?.removeEventListener('abort',cancel)
      clearTimeout(timer)
      channel.off('data', data)
      channel.off('close', closed)
      channel.off('error', closed)
      if (error) reject(error)
      else resolve(value!)
    }
    const cancel = () => finish(new Error('账户操作已取消，请重新刷新'))
    const closed = () => finish(new Error('终端已断开，请重新连接'))
    const data = (chunk: Buffer) => {
      const text = tail + chunk.toString('latin1')
      const match = reply.exec(text)
      if (match) finish(undefined, Number(match[1]))
      else tail = text.slice(-100)
    }
    const timer = setTimeout(() => finish(new Error('未收到终端结果，请检查当前 Shell 后刷新')), timeout)
    signal?.addEventListener('abort',cancel,{once:true})
    channel.on('data', data)
    channel.once('close', closed)
    channel.once('error', closed)
    // Configuration is placed on the input line. The administrator executes it
    // at the foreground shell prompt.
    channel.write(command.replace('__TD_REPLY__', tag), (err?: Error | null) => {
      if (err) finish(err)
      else if (!signal?.aborted) ready?.()
    })
  })
}

export async function foregroundShellUid(client: Client) {
  const {code,output} = await execute(client,'exec /bin/sh -s',Buffer.from(shellUid),128,5000)
  if (code === 0 && output === 'nested-ssh')
    throw new Error('终端正在使用嵌套 SSH，运维操作已暂停。请用 exit 返回原主机，或为目标主机新建会话。')
  if (code !== 0 || !/^(?:busy|[0-9]+)$/.test(output))
    throw new Error('无法确认当前终端的前台环境，请返回原主机的 Shell 后重试')
  return output
}

export async function terminalIsRoot(client: Client) {
  return (await foregroundShellUid(client)) === '0'
}

// These root-managed records are readable by the SSH login user. The sudoers
// drop-in itself is normally 0440 and is checked again by the root apply script.
const accountAdminRecords = `base=/etc/termdesk-sudo/$user
inherit=no
if [ -d /etc/termdesk-sudo ] && [ ! -x /etc/termdesk-sudo ]; then exit 31; fi
if [ -d "$base" ]; then
  [ -x "$base" ] && [ -x /etc/pam.d ] || exit 31
  for file in "/etc/pam.d/termdesk-sudo-$user" /etc/pam.d/su /etc/termdesk-sudo/.su/users; do
    [ ! -e "$file" ] || [ -r "$file" ] || exit 31
  done
  [ ! -d /etc/termdesk-sudo/.su ] || [ -x /etc/termdesk-sudo/.su ] || exit 31
  if grep -Fxqs -- "auth required pam_exec.so quiet seteuid /etc/termdesk-sudo/$user/auth $user" "/etc/pam.d/termdesk-sudo-$user" &&
    [ -s /etc/pam.d/termdesk-su-auth ] &&
    grep -Fxqs 'auth substack termdesk-su-auth' /etc/pam.d/su &&
    grep -Fxqs -- "$user" /etc/termdesk-sudo/.su/users; then
    [ "$(cat "$base/uid")" = "$uid" ] && [ "$(cat "$base/namespace")" = "$namespace" ] &&
      [ -s "$base/signers" ] || exit 31
    inherit=yes
  fi
fi`
const sudoRuleMatches = 'grep -Fqs -- "pam_service=termdesk-sudo-$user," "/etc/sudoers.d/termdesk-$user"'

export async function loginAccountAdminEnabled(client: Client, user:string, namespace:string) {
  if (!validLinuxUsername(user) || !/^termdesk-sudo-[a-f0-9]{64}$/.test(namespace)) throw new Error('账户或服务器身份无效')
  const probe = `set -eu
user=${user}
namespace=${namespace}
uid=$(id -u "$user")
${accountAdminRecords}
if [ "$inherit" = yes ] && [ -x /etc/sudoers.d ]; then
  rule=/etc/sudoers.d/termdesk-$user
  if [ ! -f "$rule" ]; then inherit=no
  elif [ -r "$rule" ] && ! ${sudoRuleMatches}; then inherit=no
  fi
fi
printf '%s' "$inherit"`
  const {code,output} = await execute(client,'exec /bin/sh -s',Buffer.from(probe),128,5000)
  if (code !== 0 || !['yes','no'].includes(output)) throw new Error('无法读取账户的管理员权限，请刷新重试')
  return output === 'yes'
}

const validFingerprint=(fp:unknown):fp is string=>typeof fp==='string' && /^SHA256:[A-Za-z0-9+/]{43}$/.test(fp)
// EL 8 minimal installations can provide only the system Python interpreter.
const keyInterpreter = `export PATH=/usr/sbin:/usr/bin:/sbin:/bin
python=$(command -v python3 || true)
[ -n "$python" ] || python=/usr/libexec/platform-python
[ -x "$python" ] || exit 39`
export async function listAuthorizedAccountKeys(client:Client,user:string):Promise<AccountKeySnapshot> {
  if (!validLinuxUsername(user) || user==='root') throw new Error('请选择当前 SSH 登录的普通账户')
  const {code,output}=await execute(client,keyInterpreter+'\nexec "$python" -I - list '+user,Buffer.from(accountKeysProgram),160*1024)
  if(code!==0)throw new Error('无法读取账户的 authorized_keys，请检查文件权限及服务器上的 Python 3 和 ssh-keygen')
  const data=JSON.parse(output) as AccountKeySnapshot
  if(!data || !/^[a-f0-9]{64}$/.test(data.revision) || !Array.isArray(data.keys) || data.keys.length>512 ||
    !data.keys.every(k=>k && validFingerprint(k.fingerprint) && typeof k.algorithm==='string' && /^[a-zA-Z0-9_-]{1,64}$/.test(k.algorithm) && typeof k.restricted==='boolean')) throw new Error('服务器返回的公钥列表无效')
  return data
}

function accountKeySteps(user:string, keys:string[], change:AccountKeyChange) {
  if (!change || !/^[a-f0-9]{64}$/.test(change.revision) || typeof change.adminEnabled!=='boolean' || !Array.isArray(change.remove) ||
      change.remove.length>512 || !change.remove.every(validFingerprint) || !Array.isArray(change.fingerprints) ||
      keys.length!==change.fingerprints.length || !keys.every((key,i)=>change.fingerprints[i]==='SHA256:'+createHash('sha256').update(Buffer.from(key.split(' ')[1],'base64')).digest('base64').replace(/=+$/,'')))
    throw new Error('公钥选择已变化，请刷新重新核对')
  const payload=Buffer.from(JSON.stringify({revision:change.revision,add:keys,remove:change.remove})).toString('base64')
  return (mode:'check'|'apply'|'signers')=>(mode==='signers'?'':'runuser -u '+user+' -- ')+'"$python" -I - '+mode+' '+user+" <<'TERMDESK_ACCOUNT_KEYS'\nREVIEWED_CHANGE = '"+payload+"'\n"+accountKeysProgram+'\nTERMDESK_ACCOUNT_KEYS'
}

export function existingAccountScript(user: string, uid: string, keys: string[], admin: boolean, namespace: string, change?:AccountKeyChange) {
  if (!validLinuxUsername(user) || !/^[1-9]\d*$/.test(uid) || !/^termdesk-sudo-[a-f0-9]{64}$/.test(namespace)
      || (!keys.length && (!change?.remove.length || admin)) || !keys.every(validAccountPublicKey)) throw new Error('账户或公钥信息无效')
  const steps=change && accountKeySteps(user,keys,change)
  const legacyDsa=keys.some(key=>key.startsWith('ssh-dss '))
  if(admin && legacyDsa)throw new Error('DSA 密钥不支持提权，请选择 Ed25519、RSA 或 ECDSA 密钥')
  const keyInput = (values:string[]) => "<<'TERMDESK_PUBLIC_KEYS'\n" + values.join('\n') + '\nTERMDESK_PUBLIC_KEYS'
  const configureAdmin = `base=/etc/termdesk-sudo/${user}
if [ -e "$base" ]; then
  [ "$(cat "$base/uid")" = ${uid} ] && [ "$(cat "$base/namespace")" = ${namespace} ] || exit 31
elif [ -e /etc/sudoers.d/termdesk-${user} ] || [ -e /etc/pam.d/termdesk-sudo-${user} ] || [ -e /etc/pam.d/termdesk-sudo-i-${user} ]; then exit 31
fi
signers=$(mktemp /run/termdesk-signers.XXXXXXXX)
trap 'rm -f -- "$signers"' EXIT
if [ -f "$base/signers" ]; then
  awk -v u=${user} '$1==u && NF==3 { print $2, $3; next } { exit 1 }' "$base/signers" > "$signers"
fi
while IFS= read -r key; do
  grep -Fxq -- "$key" "$signers" || printf '%s\\n' "$key" >> "$signers"
done ${keyInput(keys)}`
  return `set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
[ "$(id -u)" = 0 ] || exit 20
exec 8>/run/termdesk-user-cleanup.lock
flock -n 8 || exit 32
[ "$(id -u ${user})" = ${uid} ] && [ "$(getent -s files passwd ${user})" = "$(getent passwd ${user})" ] || exit 31
user=${user}
uid=${uid}
namespace=${namespace}
${accountAdminRecords}
if [ "$inherit" = yes ] && ! ${sudoRuleMatches}; then inherit=no; fi
${steps ? keyInterpreter+'\n[ "$inherit" = '+(change!.adminEnabled?'yes':'no')+' ] || exit 36\n'+steps('check') : ''}
${legacyDsa ? '[ "$inherit" = no ] || exit 35' : ''}
${admin ? 'if [ "$inherit" = no ]; then\n'+configureAdmin+'\nfi' : ''}
${steps ? '' : installKeyCommand(user,uid,keys.length)+' '+keyInput(keys)}
if [ "$inherit" = yes ] && [ ${keys.length} -gt 0 ]; then
  ${keys.some(key=>!key.startsWith('sk-')) ? '(\n'+suSetup(user,namespace,true)+'\n)' : ''}
  (
${inheritAdminKeys}
  ) ${keyInput(keys)}
${admin ? 'else\n(\n'+sudoSetup(user,uid,namespace)+'\n) < "$signers"' : ''}
fi
${steps && change!.remove.length ? 'if [ -e "$base" ]; then\n  [ "$(cat "$base/uid")" = "$uid" ] && [ "$(cat "$base/namespace")" = "$namespace" ] && [ -f "$base/signers" ] || exit 31\n'+steps('signers')+'\nfi' : ''}
${steps ? steps('apply') : ''}
`
}

// The login user uploads public provisioning data. Root works on a bounded
// private copy, verifies the exact bytes, and only then runs that copy.
export async function withVerifiedTerminalScript<T>(client: Client, user: string, script: string, signal: AbortSignal, run:(command:string)=>Promise<T>) {
  const digest = createHash('sha256').update(script).digest('hex')
  const staged = await execute(client, `umask 077; f=$(mktemp /tmp/termdesk-account.XXXXXXXXXXXX) || exit 1; cat > "$f" && printf '%s' "$f" || { rm -f -- "$f"; exit 1; }`, Buffer.from(script))
  const file = staged.output
  if (staged.code !== 0 || !/^\/tmp\/termdesk-account\.[a-zA-Z0-9]{12}$/.test(file)) throw new Error('无法准备终端账户操作')
  try {
    signal.throwIfAborted()
    const apply = [
      'set -eu', 'export PATH=/usr/sbin:/usr/bin:/sbin:/bin',
      '[ "$(id -u)" = 0 ] || exit 20',
      'work=$(mktemp /run/termdesk-account.XXXXXXXX)',
      'trap "rm -f -- \\"$work\\"" EXIT',
      `timeout 5 runuser -u "$1" -- head -c ${Buffer.byteLength(script)+1} ${file} > "$work"`,
      `printf "%s  %s\\n" ${digest} "$work" | sha256sum -c --status || exit 31`,
      '/bin/sh "$work"'
    ].join('; ')
    const loginArg = "'" + user.replaceAll("'", "'\\''") + "'"
    const quotedApply = "'" + apply.replaceAll("'", "'\\''") + "'"
    return await run(`/bin/sh -c ${quotedApply} sh ${loginArg}`)
  } finally {
    await execute(client, 'rm -f -- '+file, Buffer.alloc(0)).catch(() => {})
  }
}

export function runTerminalAccountScript(client: Client, channel: ClientChannel, user: string, script: string, signal: AbortSignal, ready:()=>void, checkInput:()=>void) {
  return withVerifiedTerminalScript(client,user,script,signal,command=>{
    checkInput()
    return terminalReply(channel, ` ${command}; printf '\\n__TD_REPLY__:%s\\n' "$?"`, 120000, signal, ready)
  })
}
