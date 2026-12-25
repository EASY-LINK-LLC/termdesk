import { constants, publicEncrypt } from 'node:crypto'
import type { Client, ClientChannel } from 'ssh2'
import cleanupScript from './linux-user-cleanup.sh?raw'
import { initializationUsed, releaseInitialization } from './sshInitialization'
import { allowNewAccount, rootLoginPolicy } from './rootLoginPolicy'
import { isRootPolicy, type RootPolicy, ROOT_SESSION_REQUIRED, validAccountSshPort, type LinuxUserList, type LinuxUser, validLinuxUsername, type LinuxAccountInput, type LinuxAccountResult, type InitializedLogin } from '../shared/linuxAccount'
import { portCommand, randomSshPort } from './sshPortMigration'
import { sudoSetup, suSetup } from './sudoSetup'
import { accountLoginKeys, isFidoReference } from '../shared/vault'

export function validAccountPublicKey(key:string) {
  return /^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ecdsa-sha2-nistp256|ssh-ed25519)@openssh\.com) [A-Za-z0-9+/]+={0,2}$/.test(key) && !key.includes('\n')
}

function validateRootPassword(password: unknown) {
  if (typeof password !== 'string' || !/^[A-Za-z0-9_!@%+=.-]{32,128}$/.test(password)) throw new Error('请使用生成的随机 root 密码')
}

export function validateAccountInput(input: LinuxAccountInput, currentPort:number) {
  if (!input || !validLinuxUsername(input.username)) throw new Error('用户名须为 1–32 个小写字母、数字、下划线或短横线，首字符为字母或下划线')
  const existing = input.mode==='port' || input.mode==='maintenance'
  if (!existing && input.username==='root') throw new Error('请填写普通账户的用户名')
  if (input.mode!==undefined && !['initialize','bind','terminal','port','maintenance'].includes(input.mode)) throw new Error('账户操作无效')
  if ('rootPolicy' in input && input.rootPolicy!==undefined) {
    if (!isRootPolicy(input.rootPolicy) || (input.mode!=='maintenance' && input.mode!=='initialize')) throw new Error('无效的 root 登录策略')
    if (!existing && input.rootPolicy!=='yes' && !input.sudo) throw new Error('限制 root 登录前必须启用并验证新账号的提权权限')
  }
  if (existing) {
    const changing=input.port!==undefined && input.port!==currentPort
    if (input.sudo || input.credentialIds!==undefined || (input.credentialId!==undefined)!==changing || (input.mode==='port' && !changing))
      throw new Error('请核对新 SSH 端口和验证凭据')
    if(input.mode==='maintenance' && !changing && !input.rootPassword && !input.rootPolicy)throw new Error('请选择要执行的操作')
  }
  if(input.mode==='bind' && input.port!==currentPort)throw new Error('切换登录账号不能同时修改 SSH 端口')
  if ('oneClick' in input && input.oneClick!==true)throw new Error('无效的初始化选项')
  if ('rotateRoot' in input && (input.mode!=='initialize' || input.rotateRoot!==false))throw new Error('无效的密码选项')
  if (input.mode==='terminal' || input.mode==='port' || input.mode==='bind' || 'rotateRoot' in input) {
    if (input.rootPassword !== undefined) throw new Error('当前操作不能修改 root 密码')
  } else if(input.mode!=='maintenance' || input.rootPassword!==undefined) validateRootPassword(input.rootPassword)
  if (input.port !== undefined && !validAccountSshPort(input.port, currentPort)) throw new Error('新 SSH 端口须为 20000–59999 的整数')
  if (typeof input.sudo !== 'boolean' || input.credentialId !== undefined && input.credentialIds !== undefined) throw new Error('账户选项无效')
  const ids = input.credentialIds === undefined ? (input.credentialId === undefined ? [] : [input.credentialId]) : input.credentialIds
  if (!Array.isArray(ids) || (!ids.length && !existing) || !Array.from(ids).every(id => isFidoReference(id) || typeof id==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))) throw new Error('请选择已登记的 SSH 密钥或 YubiKey')
  return [...new Set(ids)]
}

// Commands use a fresh non-PTY channel. Never include the password in a command,
// terminal transcript, error message or process argument.
export function execute(client: Client, command: string, input: Buffer, maxOutput=4096, timeoutMs=30000): Promise<{code: number; output: string}> {
  return new Promise((resolve, reject) => {
    let channel: ClientChannel | undefined, settled = false, bytes = 0
    const chunks:Buffer[]=[]
    const finish = (code?: number) => {
      if (settled) return
      settled = true
      if(timer)clearTimeout(timer)
      client.removeListener('close', disconnected)
      input.fill(0)
      if (code === undefined) reject(new Error('未收到服务器的完整结果，请检查账户状态后再试'))
      else resolve({code, output: Buffer.concat(chunks).toString('utf8').trimEnd()})
    }
    const disconnected = () => finish()
    const timer = timeoutMs ? setTimeout(() => { finish(); channel?.destroy() }, timeoutMs) : undefined
    client.once('close', disconnected)
    client.exec(command, (error, stream) => {
      if (error) { finish(); return }
      channel = stream
      stream.on('error', disconnected)
      if (settled) { stream.destroy(); return }
      stream.stderr.resume()
      stream.on('data', (chunk:Buffer)=>{
        bytes+=chunk.length
        if(bytes>maxOutput){finish();stream.destroy();return}
        chunks.push(chunk)
      })
      stream.once('close', (code: number | null) => finish(typeof code === 'number' ? code : undefined))
      stream.end(input)
    })
  })
}

// Use the target's actual parser before useradd. Version strings cannot tell us
// whether its distribution backported security-key support.
const checkPublicKeys = (count:number) => `checked=0
while IFS= read -r key; do
  if ! report=$(printf "%s\\n" "$key" | ssh-keygen -lf - 2>/dev/null) || [ -z "$report" ]; then
    case "$key" in sk-*) exit 34 ;; *) exit 35 ;; esac
  fi
  checked=$((checked+1))
done
[ "$checked" -eq ${count} ] || exit 36`

const createUserScript = (rotate: boolean, count:number) => `
export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
if [ -r /etc/os-release ]; then . /etc/os-release
elif [ -r /usr/lib/os-release ]; then . /usr/lib/os-release
else exit 21; fi
case "$ID" in debian|ubuntu|centos|rocky|almalinux) ;; *) exit 21 ;; esac
getent passwd "$user" >/dev/null
case $? in
  0) exit 22 ;;
  2) ;;
  *) exit 26 ;;
esac
[ "$(id -u)" = 0 ] || exit 20
for dep in runuser ssh-keygen useradd; do command -v "$dep" >/dev/null || exit 33; done
${rotate ? 'command -v chpasswd >/dev/null || exit 29' : ''}
home="/home/$user"
[ ! -e "$home" ] && [ ! -L "$home" ] || exit 23
for path in "/etc/termdesk-sudo/$user" "/etc/sudoers.d/termdesk-$user" "/etc/pam.d/termdesk-sudo-$user" "/etc/pam.d/termdesk-sudo-i-$user"; do
  [ ! -e "$path" ] && [ ! -L "$path" ] || exit 28
done
if [ "$admin" = yes ]; then
  command -v sudo >/dev/null || exit 24
  for dep in setpriv ssh-keygen setsid visudo timeout base64; do command -v "$dep" >/dev/null || exit 27; done
  [ -d /etc/sudoers.d ] && [ -f /etc/pam.d/sudo ] || exit 27
fi
${checkPublicKeys(count)}
useradd -p '*' -m -d "$home" -s /bin/bash "$user" || {
  [ "$?" = 9 ] && exit 22
  exit 25
}
id -u "$user"
`
const failures: Record<number, string> = {
  20: ROOT_SESSION_REQUIRED,
  21: '不支持当前系统。初始化仅支持 Debian、Ubuntu、Rocky Linux、CentOS 和 AlmaLinux',
  22: '账户已存在，请更换用户名',
  23: '目标主目录已存在，请检查后使用其他用户名',
  24: '服务器缺少 sudo',
  25: '服务器未能创建账户，请检查账户和主目录状态',
  26: '无法检查服务器上的用户名，初始化已停止',
  27: '服务器缺少密钥提权 所需的 OpenSSH 工具或 PAM/sudo 配置',
  28: '该用户名已有 sudo 初始化配置，请先核对已有配置或更换用户名',
  29: '请检查服务器是否安装 chpasswd，提权初始化还需要 openssl',
  33: '创建账户需要服务器安装 useradd、runuser 和 ssh-keygen',
  34: '服务器的 ssh-keygen 无法解析所选 FIDO2 公钥，未创建账号。请确认服务器支持 OpenSSH 安全密钥，或改选普通 SSH 密钥。',
  35: '服务器的 ssh-keygen 无法解析所选 SSH 公钥，未创建账号。请检查公钥格式和算法支持。',
  36: '服务器收到的公钥数量不完整，未创建账号。请检查 SSH 连接后重试。'
}

// Never expose shell output, key material or filesystem contents in the panel.
const keyFailures:Record<number,string>={
  50:'目标账号的 UID 已变化，请重新核对账号。',
  51:'无法进入目标账号的主目录，请检查目录和权限。',
  52:'无法安全访问 .ssh 目录，请检查目录类型、所有者和权限。',
  53:'无法访问或写入 authorized_keys，请检查文件类型、权限和可用空间。',
  54:'服务器的 ssh-keygen 无法计算公钥指纹，请检查密钥算法支持。',
  55:'收到的公钥数量不完整，请检查 SSH 连接。',
  56:'服务器的 ssh-keygen 无法解析 FIDO2 公钥，请确认服务器支持 OpenSSH 安全密钥。'
}
function keyFailure(code:number){
  return keyFailures[code]??'服务器未完成公钥登记，请检查 runuser、账号权限和 SSH 连接。'
}

class AccountPreflightError extends Error {}
function creationFailure(code:number){
  const reason=failures[code]??'服务器未能确认账户创建结果'
  return failures[code] && code!==25 ? new AccountPreflightError(reason) : new Error(reason)
}

export type TerminalRunner = (script:string, portChange?:boolean) => Promise<{code:number; output:string}>
interface PendingKey { loginKeys:string[]; loginPublicKeys:string[]; rotate?:boolean; policy?:RootPolicy; terminal?:boolean; initialize?:boolean; username: string; uid: string; namespace: string; step: NonNullable<LinuxAccountResult['pendingStep']>; publicKeys: string[]; result: LinuxAccountResult }

// Keep creation and provisioning under the same lock. Only the new UID is
// returned through the terminal. A retry must still refer to that local UID.
function terminalCreationScript(pending:PendingKey) {
  const {username,uid,namespace,publicKeys,result,step} = pending
  const input = "<<'TERMDESK_KEYS'\n" + publicKeys.join('\n') + '\nTERMDESK_KEYS'
  const create = uid ? 'uid='+uid : `create_user() {
${createUserScript(false,publicKeys.length)}
}
uid=$(create_user ${input}
) || exit $?`
  return `export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C
[ "$(id -u)" = 0 ] || exit 20
exec 8>/run/termdesk-user-cleanup.lock
flock -n 8 || exit 32
user=${username}
admin=${result.sudo ? 'yes' : 'no'}
${pending.rotate ? 'command -v openssl >/dev/null && command -v chpasswd >/dev/null || exit 29' : ''}
${create}
case "$uid" in ''|0*|*[!0-9]*) exit 31 ;; esac
[ "$(id -u "$user")" = "$uid" ] && [ "$(getent -s files passwd "$user")" = "$(getent passwd "$user")" ] || exit 31
printf 'TD_UID=%s\\n' "$uid"
exec >/dev/null 2>&1
${step === 'keys' ? installKeyCommand(username,'$uid',publicKeys.length)+' '+input+'\nkey_status=$?; case "$key_status" in 0) ;; 5[0-6]) exit "$key_status" ;; *) exit 39 ;; esac' : ''}
${result.sudo ? '(\n'+sudoSetup(username,'$uid',namespace)+'\n) '+input+'\n[ "$?" = 0 ] || exit 40' : ''}
exit 0
`
}

// The upload channel belongs to the ordinary SSH login. Stage only a sealed
// payload there. The short-lived decryption key stays in a root-only directory.
async function rotateInTerminal(run:TerminalRunner, pending:PendingKey, draft:RootDraft) {
  const reply=await run(`set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 077
dir=$(mktemp -d /run/termdesk-rotate.XXXXXXXXXXXX)
trap 'rm -f "$dir/key"; rmdir "$dir"' EXIT
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out "$dir/key" 2>/dev/null
printf '%s\\n' "$dir"
openssl pkey -in "$dir/key" -pubout
trap - EXIT`)
  const match=/^(\/run\/termdesk-rotate\.[a-zA-Z0-9]{12})\n(-----BEGIN PUBLIC KEY-----[\s\S]+-----END PUBLIC KEY-----)$/.exec(reply.output.trim())
  if (reply.code || !match) throw new Error('无法准备 root 密码更新')
  const [,dir,publicKey]=match
  const cleanup=`rm -f ${dir}/key; rmdir ${dir}`
  try {
    const password=Buffer.from(draft.read())
    let sealed:string
    try {
      sealed=publicEncrypt({key:publicKey,padding:constants.RSA_PKCS1_OAEP_PADDING,oaepHash:'sha256'},password).toString('base64')
    } finally { password.fill(0) }
    const changed=await run(`set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
trap '${cleanup}' EXIT
${pending.uid ? `[ "$(id -u ${pending.username})" = "${pending.uid}" ]` : '[ "$(id -u)" = 0 ]'}
password=$(printf '%s' '${sealed}' | openssl base64 -d -A | openssl pkeyutl -decrypt -inkey ${dir}/key -pkeyopt rsa_padding_mode:oaep -pkeyopt rsa_oaep_md:sha256 -pkeyopt rsa_mgf1_md:sha256)
[ "\${#password}" -ge 32 ]
printf 'root:%s\\n' "$password" | chpasswd`)
    if (changed.code) throw new Error('未确认 root 密码更新结果')
  } catch (error) {
    await run(`if [ -d ${dir} ]; then ${cleanup}; fi`).catch(()=>{})
    throw error
  }
}

// The home directory belongs to the new account. Drop privileges before touching
// any path in it, including on retries after that account has already logged in.
export function installKeyCommand(username:string, uid:string, count:number) {
  return `export PATH=/usr/sbin:/usr/bin:/sbin:/bin
  [ "$(id -u ${username})" = "${uid}" ] || exit 50
  runuser -u ${username} -- sh -ec '
    cd "$HOME" || exit 51
    umask 077
    [ ! -L .ssh ] && mkdir -p .ssh && chmod 700 .ssh && cd .ssh || exit 52
    [ ! -L authorized_keys ] && { [ ! -e authorized_keys ] || [ -f authorized_keys ]; } || exit 53
    touch authorized_keys && chmod 600 authorized_keys || exit 53
    count=0
    while IFS= read -r key; do
      if ! grep -Fxq -- "$key" authorized_keys; then
        fingerprint=$(printf "%s\\n" "$key" | ssh-keygen -lf - | cut -d " " -f2)
        [ -n "$fingerprint" ] || { case "$key" in sk-*) exit 56 ;; *) exit 54 ;; esac; }
        if ! ssh-keygen -lf authorized_keys 2>/dev/null | cut -d " " -f2 | grep -Fxq -- "$fingerprint"; then
          printf "\\n%s\\n" "$key" >> authorized_keys || exit 53
        fi
      fi
      count=$((count+1))
    done
    [ "$count" -eq ${count} ] || exit 55
  '`
}
async function installKey(client: Client, pending: PendingKey) {
  const {username, uid, publicKeys} = pending
  const command = installKeyCommand(username,uid,publicKeys.length)
  const reply = await execute(client, command, Buffer.from(publicKeys.join('\n') + '\n'))
  return reply.code
}

function rootFromUid(uid: string) {
  if (!/^\d+$/.test(uid)) throw new Error('无法确认 SSH 会话权限，请重新打开面板')
  return uid === '0'
}

export async function isRootSession(client: Client): Promise<boolean> {
  const { code, output } = await execute(client, 'id -u', Buffer.alloc(0))
  if (code !== 0) throw new Error('无法读取 SSH 会话权限，请重新打开面板')
  return rootFromUid(output)
}

export async function listLinuxUsers(client:Client):Promise<LinuxUserList> {
  const {code,output}=await execute(client,'action=list\n'+cleanupScript,Buffer.alloc(0),2*1024*1024)
  if(code!==0)throw new Error(failures[code]??'无法读取服务器用户列表')
  const [sessionUid, ...rows] = output.split('\n')
  const isRoot = rootFromUid(sessionUid)
  const users = rows.map(line=>{
    const [username,uid,home,status,...extra]=line.split(':')
    if(extra.length||!username||!/^\d+$/.test(uid)||!['ok','system','external','shared','path'].includes(status))throw new Error('服务器返回的用户记录无效')
    return {username,uid:Number(uid),home,status:status as LinuxUser['status']}
  })
  // Keep the full remote inventory for shared-home checks, but never offer system accounts.
  return {isRoot, users:users.filter(user=>user.status!=='system')}
}

function cleanupInput(user:LinuxUser) {
  if(user.status!=='ok'||!Number.isSafeInteger(user.uid)||user.uid<=0||!/^[A-Za-z_][A-Za-z0-9_.-]*\$?$/.test(user.username)||!/^\/[A-Za-z0-9_./-]+$/.test(user.home))throw new Error('请选择可清理的本地普通用户')
  return [user.username,user.uid,user.home,''].join('\n')
}

export function terminalCleanupScript(user:LinuxUser) {
  return "exec 0<<'TERMDESK_CLEANUP_TARGET'\n"+cleanupInput(user)+'TERMDESK_CLEANUP_TARGET\naction=delete\n'+cleanupScript
}

export async function removeLinuxUser(client:Client,user:LinuxUser) {
  const {code}=await execute(client,'action=delete\n'+cleanupScript,Buffer.from(cleanupInput(user)),4096,0)
  checkCleanupResult(code)
}

export function checkCleanupResult(code:number) {
  if(code===0)return
  const errors:Record<number,string>={20:'请使用 root 权限的 SSH 账号连接',31:'账号信息已变化，请刷新后重新选择',32:'用户管理操作正在进行，请稍后重试',33:'主目录不是可独立清理的目录，请检查所有者、共享目录与挂载点',34:'清理未完成，请刷新并检查活动进程、账号及主目录状态'}
  throw new Error(errors[code]??failures[code]??'清理未完成，请核对账号、主目录及 TermDesk 提权配置')
}

export interface RootDraft { save(value:string):void; read():string; clear():void }

export class LinuxAccountOperations {
  constructor(
    private readonly saveRoot: (password:string|undefined,login?:InitializedLogin) => Promise<void>,
    private readonly portAccess: {current:number; probe:(port:number,username:string,key:string)=>Promise<void>; login:(port:number,username:string,ids:string[],existing?:boolean,admin?:boolean)=>Promise<void>; verifyAdminSession?:()=>Promise<void>; migrated?:(port:number)=>void; savePort?:(port:number)=>Promise<void>},
    private readonly draft: RootDraft
  ) { this.portAccess={...portAccess} }
  private pending?: PendingKey
  private busy = false

  async create(client: Client, input: LinuxAccountInput, publicKeys: string[], namespace: string, runTerminal?:TerminalRunner): Promise<LinuxAccountResult> {
    const credentialIds = validateAccountInput(input,this.portAccess.current)
    if (!/^termdesk-sudo-[a-f0-9]{64}$/.test(namespace)) throw new AccountPreflightError('服务器身份无效')
    const expectedKeys = input.mode === 'port' || input.mode==='maintenance' ? 0 : credentialIds.length
    if (publicKeys.length !== expectedKeys || publicKeys.some((key,i) => !validAccountPublicKey(key) || key.startsWith('sk-')!==isFidoReference(credentialIds[i])))
      throw new AccountPreflightError('请重新选择已登记的 SSH 密钥或 YubiKey')
    if(input.sudo && publicKeys.some(key=>key.startsWith('ssh-dss ')))throw new AccountPreflightError('DSA 密钥不支持提权，请选择 Ed25519、RSA 或 ECDSA 密钥')
    if (this.busy) throw new Error('当前会话正在处理账户')
    if (this.pending) throw new Error('请先重试未完成的初始化步骤')
    const {username,sudo,port}=input
    const policy='rootPolicy' in input ? input.rootPolicy : undefined
    const rotate=input.rootPassword!==undefined
    const maintenance=input.mode==='maintenance'
    const portOnly=input.mode==='port'
    const initialize=!maintenance && !portOnly && input.mode!=='terminal'

    if(input.rootPassword!==undefined)this.draft.save(input.rootPassword)
    this.busy=true
    try {
      if(maintenance && policy && policy!=='yes' && port!==undefined && port!==this.portAccess.current)await this.requireAdminSession()
      const loginKeys=accountLoginKeys(credentialIds)
      const loginPublicKeys=publicKeys.filter((_,i)=>loginKeys.includes(credentialIds[i]))
      const result:LinuxAccountResult={username,sudo,port:port??this.portAccess.current,credentialIds,credentialId:loginKeys[0],keyStatus:'skipped'}
      const pending:PendingKey={loginKeys,loginPublicKeys,terminal:!!runTerminal,initialize,rotate,policy,username,uid:'',namespace,step:'keys',publicKeys:[...new Set(publicKeys)],result}
      if(maintenance || portOnly){
        result.maintenance=maintenance
        result.portOnly=portOnly
        pending.step='port'
        return await this.register(client,pending,runTerminal)
      }
      if(runTerminal || input.mode==='terminal')return await this.registerTerminal(client,pending,runTerminal)
      if (port===undefined && this.portAccess.current===22)result.port=randomSshPort(22)
      const {code,output}=await execute(client,`user=${username}; admin=${sudo ? 'yes' : 'no'}; ${createUserScript(rotate,pending.publicKeys.length)}`,Buffer.from(pending.publicKeys.join('\n')+'\n'))
      if(code!==0)throw creationFailure(code)
      if(!/^[1-9]\d*$/.test(output))throw new Error('服务器已执行创建命令，请检查账户状态')
      pending.uid=output
      this.pending=pending
      return await this.register(client,pending)
    }finally{this.busy=false;if(rotate&&!this.pending)this.draft.clear()}
  }

  // Only the one-click entry claims the server. A retry keeps the original UID
  // and any encrypted recovery draft, but drops unrelated later operations.
  async initializeOnce(run:TerminalRunner, create:()=>Promise<LinuxAccountResult>){
    if(this.pending || this.busy)throw new Error('请先完成当前会话的账户操作')
    await initializationUsed(run,true)
    try{
      return this.handOffInitialization(await create())
    }catch(error){
      if(error instanceof AccountPreflightError)await releaseInitialization(run)
      throw error
    }
  }

  private handOffInitialization(result:LinuxAccountResult){
    const pending=this.pending, step=result.pendingStep
    if(!pending || !step)return result
    if(step==='policy'){
      // Re-read the effective policy and verify a live admin session on the
      // standalone page. Never replay approval from the initial login.
      this.pending=undefined
      this.draft.clear()
      result.recoveryTool='policy'
      return result
    }
    pending.policy=undefined
    if(step!=='root' && step!=='save'){
      pending.rotate=false
      this.draft.clear()
    }
    if(step==='keys'||step==='sudo'){
      pending.result.port=this.portAccess.current
      result.port=this.portAccess.current
    }
    if(step==='root'||(step==='save' && pending.rotate))result.recoveryTool='password'
    else if(step==='keys'||step==='sudo'||step==='save'||((step==='verify'||step==='allowUsers') && result.port===this.portAccess.current))result.recoveryTool='accounts'
    else result.recoveryTool='port'
    return result
  }

  private async requireAdminSession(){
    if(!this.portAccess.verifyAdminSession)throw new Error('请先用普通账号登录并提权到 root')
    await this.portAccess.verifyAdminSession()
  }

  close() { this.draft.clear() }

  async enableSu(client: Client, username: string, namespace: string, run?:TerminalRunner) {
    if (!validLinuxUsername(username) || !/^termdesk-sudo-[a-f0-9]{64}$/.test(namespace)) throw new Error('账户或服务器身份无效')
    const script=suSetup(username, namespace, true)
    const reply=run?await run(script):await execute(client,script,Buffer.alloc(0))
    if (reply.code !== 0) throw new Error(reply.code === 20 ? ROOT_SESSION_REQUIRED : reply.code === 29 ? '此账户尚未在这台服务器配置 TermDesk sudo' : '无法更新 su 的 PAM 配置，请检查服务器配置')
  }

  get terminalPending() { return this.pending?.terminal === true }

  async retry(client: Client, username: string, rootPassword: string, runTerminal?:TerminalRunner, port?:number) {
    if (rootPassword && this.pending?.step !== 'finish') validateRootPassword(rootPassword)
    if (this.busy || !this.pending || username !== this.pending.username) throw new Error('当前会话没有可重试的初始化步骤')
    this.busy = true
    try {
      if (this.pending.terminal) {
        if (port !== undefined) {
          if (this.pending.step !== 'port' || !validAccountSshPort(port,this.portAccess.current)) throw new Error('请核对新 SSH 端口')
          this.pending.result.port=port
        }
        return await this.registerTerminal(client,this.pending,runTerminal)
      }
      if (rootPassword && this.pending.step === 'save' && this.draft.read() !== rootPassword)
        return {...this.pending.result, pendingStep:this.pending.step}
      rootPassword=''
      return await this.register(client, this.pending)
    } finally { this.busy = false }
  }

  private async registerTerminal(client:Client, pending:PendingKey, run?:TerminalRunner):Promise<LinuxAccountResult> {
    if (!run) throw new Error(ROOT_SESSION_REQUIRED)
    if (pending.step === 'keys' || pending.step === 'sudo') {
      const {code,output} = await run(terminalCreationScript(pending))
      if (code === 20) throw new AccountPreflightError(ROOT_SESSION_REQUIRED)
      if (code === 32) throw new AccountPreflightError('服务器正在处理其他账户操作，请稍后重试')
      const keyFailed=code===39 || Object.hasOwn(keyFailures,code)
      if (code !== 0 && !keyFailed && code !== 40)
        throw creationFailure(code)
      const uid = /^TD_UID=([1-9]\d*)$/m.exec(output)?.[1]
      if (!uid || (pending.uid && uid !== pending.uid)) throw new Error('无法确认新账户的 UID，请检查服务器上的账户状态')
      pending.uid = uid
      this.pending = pending
      pending.step = keyFailed ? 'keys' : code === 40 ? 'sudo' : 'port'
      if (code) return {...pending.result,keyStatus:keyFailed ? 'retry' : 'installed',pendingStep:pending.step,detail:keyFailed?keyFailure(code):undefined}
    }
    return this.register(client,pending,run)
  }

  private async register(client: Client, pending: PendingKey, run?:TerminalRunner): Promise<LinuxAccountResult> {
    const {result,policy}=pending
    const existing=result.portOnly || result.maintenance
    const restrict=!!policy && policy!=='yes'
    const changePort = (port:number,final:boolean) => {
      const script=portCommand(port,final)
      return run ? run(script,true) : execute(client,script,Buffer.alloc(0),4096,120000)
    }
    try {
      if (pending.step === 'keys') {
        const code=await installKey(client,pending)
        if(code!==0)return {...result,keyStatus:'retry',pendingStep:'keys',detail:keyFailure(code)}
        pending.step = pending.result.sudo ? 'sudo' : 'port'
      }
      if (pending.step === 'sudo') {
        const setup = await execute(client,sudoSetup(pending.username,pending.uid,pending.namespace),Buffer.from(pending.publicKeys.join('\n')+'\n'))
        if (setup.code !== 0) throw Error()
        pending.step = 'port'
      }
      const migratePort = pending.result.port !== this.portAccess.current
      const nextStep = existing ? 'verify' : 'allowUsers'
      if (pending.step === 'port' && !migratePort) pending.step = nextStep
      if (pending.step === 'port') {
        for (let attempt=0; attempt<10; attempt++) {
          const reply = await changePort(pending.result.port!,false)
          if (reply.code === 42) {
            if (run || existing) throw new Error('新 SSH 端口已占用，请更换端口')
            pending.result.port = randomSshPort(this.portAccess.current)
            continue
          }
          this.checkPortChange(reply)
          this.pending = pending
          pending.step = nextStep
          break
        }
        if (pending.step === 'port') throw new Error('未找到可用的新 SSH 端口，请重试')
      }
      const port = pending.result.port!
      if (pending.step === 'allowUsers') {
        const apply = run ?? (script=>execute(client,'exec /bin/sh -s',Buffer.from(script),4096,120000))
        result.allowUsers = await allowNewAccount(apply,pending.username,pending.uid,migratePort ? port : undefined)
        pending.step = 'verify'
      }
      const {loginKeys}=pending
      const verifyLogin = () => existing
        ? this.portAccess.login(port,pending.username,loginKeys,true)
        : restrict ? this.portAccess.login(port,pending.username,loginKeys,false,true)
        : this.portAccess.login(port,pending.username,loginKeys)
      let loginVerified = false
      if (pending.step === 'verify') {
        const probes=pending.initialize ? pending.loginPublicKeys : pending.publicKeys
        for(const key of probes)await this.portAccess.probe(port,pending.username,key)
        if (migratePort || pending.initialize) {
          await verifyLogin()
          loginVerified = true
        }
        pending.step = pending.initialize ? (pending.rotate?'root':'save') : migratePort ? 'savePort' : 'finish'
      }
      if (pending.step === 'savePort') {
        if (!this.portAccess.savePort) throw new Error('主机凭据库不可用')
        if (!loginVerified) { await verifyLogin(); loginVerified=true }
        await this.portAccess.savePort(port)
        pending.step='finish'
      }
      // Standalone operations keep the current login. Finish any port move before
      // rotating a password that might be needed to re-verify the old credential.
      if (pending.initialize && (pending.step==='root'||pending.step==='save')) {
        await this.saveAccount(client,pending,run)
        pending.step='finish'
      }
      if (pending.step==='finish') {
        if (migratePort) {
          if (!loginVerified) { await verifyLogin(); loginVerified=true }
          this.checkPortChange(await changePort(port,true))
          this.portAccess.current=port
          this.portAccess.migrated?.(port)
          result.portSaved=true
        }
        if(policy)pending.step='policy'
        else if(result.maintenance && pending.rotate)pending.step='root'
      }
      if (pending.step==='policy' && policy) {
        if(restrict){
          if(result.maintenance)await this.requireAdminSession()
          else if(!loginVerified)await verifyLogin()
        }
        await rootLoginPolicy(run??(script=>execute(client,script,Buffer.alloc(0))),policy,result.portSaved?port:undefined)
        result.rootPolicy=policy
        if(result.maintenance && pending.rotate)pending.step='root'
      }
      if (result.maintenance && (pending.step==='root'||pending.step==='save'))await this.saveAccount(client,pending,run)
      this.pending = undefined
      return {...result,keyStatus:existing?'skipped':'installed'}
    } catch (error) {
      if (existing && (pending.step==='port'||(pending.step==='policy' && !result.portSaved))) throw error
      this.pending=pending
      const detail = pending.step==='keys' ? '未收到完整的登记结果，请检查 SSH 连接。'
        : ['port','allowUsers','verify','savePort','finish','policy'].includes(pending.step) && error instanceof Error ? error.message : undefined
      return {...pending.result,detail,keyStatus:existing ? 'skipped' : pending.step === 'keys' ? 'retry' : 'installed',pendingStep:pending.step}
    }
  }
  private async saveAccount(client:Client,pending:PendingKey,run?:TerminalRunner) {
    if(pending.step==='root'){
      if(run)await rotateInTerminal(run,pending,this.draft)
      else {
        const input=Buffer.from('root:'+this.draft.read()+'\n')
        const check=pending.uid ? `[ "$(id -u ${pending.username})" = "${pending.uid}" ]` : '[ "$(id -u)" = 0 ]'
        const rotation=await execute(client,`export PATH=/usr/sbin:/usr/bin:/sbin:/bin; ${check} && chpasswd`,input)
        if(rotation.code!==0)throw Error()
      }
      pending.step='save'
    }
    const login=pending.initialize ? {port:pending.result.port!,username:pending.username,credentialIds:pending.loginKeys} : undefined
    await this.saveRoot(pending.rotate?this.draft.read():undefined,login)
    if(pending.rotate){
      this.draft.clear()
      pending.result.passwordSaved=true
    }
  }

  private checkPortChange({code,output}:{code:number;output:string}) {
    if (code === 0) return
    if (code === 20) throw new Error(ROOT_SESSION_REQUIRED)
    if (code === 46) throw new Error(output || '无法确认防火墙状态，请检查 UFW 和 firewalld 后重试')
    if (code === 48) throw new Error('旧 SSH 监听已关闭，专用防火墙规则清理未完成，可在本会话重试。'+output)
    if (code === 47) throw new Error('防火墙回滚未完成，请在原会话核对新端口规则')
    if (code === 49) throw new Error('SELinux 已启用，请先安装提供 semanage 的 policycoreutils-python-utils 后重试')
    if (code === 50) throw new Error('无法为新端口设置 SELinux 的 ssh_port_t 类型，请核对端口冲突和策略权限')
    if (code === 51) throw new Error('未能回滚本次新增的 SELinux 端口授权，请在原会话检查 ssh_port_t')
    if (code === 41) throw new Error('SSH 当前监听配置存在冲突，请检查 Port 和 ListenAddress')
    if (code === 43) throw new Error('无法安全重载当前 SSH 服务，请检查 sshd 服务或 socket 激活配置')
    if (code === 45) throw new Error('SSH 配置已还原，服务重载失败，请在当前会话检查监听状态')
    throw new Error('SSH 端口配置未生效，请检查 sshd、端口权限和 SELinux 策略')
  }

}
