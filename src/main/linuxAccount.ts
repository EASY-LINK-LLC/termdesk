import type { Client, ClientChannel } from 'ssh2'
import cleanupScript from './linux-user-cleanup.sh?raw'
import { ROOT_SESSION_REQUIRED, validAccountSshPort, type LinuxUserList, type LinuxUser, validLinuxUsername, type LinuxAccountInput, type LinuxAccountResult, type InitializedLogin } from '../shared/linuxAccount'
import { portCommand, randomSshPort } from './sshPortMigration'
import { sudoSetup, suSetup } from './sudoSetup'
import { isFidoReference } from '../shared/vault'

export function validAccountPublicKey(key:string) {
  return /^(?:ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp(?:256|384|521)|sk-(?:ecdsa-sha2-nistp256|ssh-ed25519)@openssh\.com) [A-Za-z0-9+/]+={0,2}$/.test(key) && !key.includes('\n')
}

function validateRootPassword(password: string) {
  if (typeof password !== 'string' || !/^[A-Za-z0-9_!@%+=.-]{32,128}$/.test(password)) throw new Error('请使用生成的随机 root 密码')
}

export function validateAccountInput(input: LinuxAccountInput, currentPort:number) {
  if (!input || !validLinuxUsername(input.username)) throw new Error('用户名须为 1–32 个小写字母、数字、下划线或短横线，首字符为字母或下划线')
  validateRootPassword(input.rootPassword)
  if (input.port !== undefined && !validAccountSshPort(input.port, currentPort)) throw new Error('新 SSH 端口须为 20000–59999 的整数')
  if (typeof input.sudo !== 'boolean' || input.credentialId !== undefined && input.credentialIds !== undefined) throw new Error('账户选项无效')
  const ids = input.credentialIds === undefined ? (input.credentialId === undefined ? [] : [input.credentialId]) : input.credentialIds
  if (!Array.isArray(ids) || !ids.length || !Array.from(ids).every(id => isFidoReference(id) || typeof id==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id))) throw new Error('请选择已登记的 SSH 密钥或 YubiKey')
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

const CREATE = `
if [ -r /etc/os-release ]; then . /etc/os-release
elif [ -r /usr/lib/os-release ]; then . /usr/lib/os-release
else exit 21; fi
case "$ID" in debian|ubuntu|centos|rocky) ;; *) exit 21 ;; esac
getent passwd "$user" >/dev/null
case $? in
  0) exit 22 ;;
  2) ;;
  *) exit 26 ;;
esac
[ "$(id -u)" = 0 ] || exit 20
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
useradd -p '*' -m -d "$home" -s /bin/bash "$user" || {
  [ "$?" = 9 ] && exit 22
  exit 25
}
id -u "$user"
`
const failures: Record<number, string> = {
  20: ROOT_SESSION_REQUIRED,
  21: '不支持当前系统。初始化仅支持 Debian、Ubuntu、CentOS 和 Rocky Linux',
  22: '账户已存在，请更换用户名',
  23: '目标主目录已存在，请检查后使用其他用户名',
  24: '服务器缺少 sudo',
  25: '服务器未能创建账户，请检查账户和主目录状态',
  26: '无法检查服务器上的用户名，初始化已停止',
  27: '服务器缺少密钥提权 所需的 OpenSSH 工具或 PAM/sudo 配置',
  28: '该用户名已有 sudo 初始化配置，请先核对已有配置或更换用户名'
}

interface PendingKey { username: string; uid: string; namespace: string; step: NonNullable<LinuxAccountResult['pendingStep']>; publicKeys: string[]; result: LinuxAccountResult }

// The home directory belongs to the new account. Drop privileges before touching
// any path in it, including on retries after that account has already logged in.
export function installKeyCommand(username:string, uid:string, count:number) {
  return `[ "$(id -u ${username})" = "${uid}" ] && runuser -u ${username} -- sh -ec '
    cd "$HOME"
    umask 077
    mkdir -p .ssh
    chmod 700 .ssh
    cd .ssh
    touch authorized_keys
    chmod 600 authorized_keys
    count=0
    while IFS= read -r key; do
      if ! grep -Fxq -- "$key" authorized_keys; then
        fingerprint=$(printf "%s\\n" "$key" | ssh-keygen -lf - | cut -d " " -f2)
        [ -n "$fingerprint" ]
        if ! ssh-keygen -lf authorized_keys 2>/dev/null | cut -d " " -f2 | grep -Fxq -- "$fingerprint"; then
          printf "\\n%s\\n" "$key" >> authorized_keys
        fi
      fi
      count=$((count+1))
    done
    [ "$count" -eq ${count} ]
  '`
}
async function installKey(client: Client, pending: PendingKey) {
  const {username, uid, publicKeys} = pending
  const command = installKeyCommand(username,uid,publicKeys.length)
  const reply = await execute(client, command, Buffer.from(publicKeys.join('\n') + '\n'))
  return reply.code === 0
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
  const errors:Record<number,string>={20:'请在当前终端切换到 root 后刷新',31:'账号信息已变化，请刷新后重新选择',32:'用户管理操作正在进行，请稍后重试',33:'主目录不是可独立清理的目录，请检查所有者、共享目录与挂载点',34:'清理未完成，请刷新并检查活动进程、账号及主目录状态'}
  throw new Error(errors[code]??failures[code]??'清理未完成，请核对账号、主目录及 TermDesk 提权配置')
}

export interface RootDraft { save(value:string):void; read():string; clear():void }

export class LinuxAccountOperations {
  constructor(
    private readonly saveRoot: (password:string,login:InitializedLogin) => Promise<void>,
    private readonly portAccess: {current:number; probe:(port:number,username:string,key:string)=>Promise<void>; login:(port:number,username:string,ids:string[])=>Promise<void>},
    private readonly draft: RootDraft
  ) {}
  private pending?: PendingKey
  private busy = false

  async create(client: Client, input: LinuxAccountInput, publicKeys: string[], namespace: string): Promise<LinuxAccountResult> {
    const credentialIds = validateAccountInput(input,this.portAccess.current)
    if (!/^termdesk-sudo-[a-f0-9]{64}$/.test(namespace)) throw new Error('服务器身份无效')
    if (publicKeys.length !== credentialIds.length || publicKeys.some((key,i) => !validAccountPublicKey(key) || key.startsWith('sk-')!==isFidoReference(credentialIds[i])))
      throw new Error('请重新选择已登记的 SSH 密钥或 YubiKey')
    if(input.sudo && publicKeys.some(key=>key.startsWith('ssh-dss ')))throw new Error('DSA 密钥不支持提权，请选择 Ed25519、RSA 或 ECDSA 密钥')
    if (this.busy) throw new Error('当前会话正在处理账户')
    if (this.pending) throw new Error('请先重试未完成的初始化步骤')
    this.draft.save(input.rootPassword)
    const {username,sudo,port}=input
    return this.createValidated(client,username,sudo,port,credentialIds,publicKeys,namespace)
  }

  private async createValidated(client:Client,username:string,sudo:boolean,port:number|undefined,credentialIds:string[],publicKeys:string[],namespace:string) {
    this.busy = true
    try {
      const {code, output} = await execute(client, `user=${username}; admin=${sudo ? 'yes' : 'no'}; ${CREATE}`, Buffer.alloc(0))
      if (code !== 0) throw new Error(failures[code] || '服务器未能确认账户创建结果')
      if (!/^[1-9]\d*$/.test(output)) throw new Error('服务器已执行创建命令，请检查账户状态')
      const result: LinuxAccountResult = {username, sudo, port:port ?? (this.portAccess.current === 22 ? randomSshPort(22) : this.portAccess.current), credentialIds, credentialId: credentialIds[0], keyStatus: 'skipped'}
      this.pending = {username, uid: output, namespace, step:'keys', publicKeys: [...new Set(publicKeys)], result}
      return await this.register(client, this.pending)
    } finally { this.busy = false; if (!this.pending) this.draft.clear() }
  }

  close() { this.draft.clear() }

  async enableSu(client: Client, username: string, namespace: string) {
    if (!validLinuxUsername(username) || !/^termdesk-sudo-[a-f0-9]{64}$/.test(namespace)) throw new Error('账户或服务器身份无效')
    const reply = await execute(client, suSetup(username, namespace), Buffer.alloc(0))
    if (reply.code !== 0) throw new Error(reply.code === 20 ? '请使用 root SSH 会话启用 su' : reply.code === 29 ? '此账户尚未在这台服务器配置 TermDesk sudo' : '无法更新 su 的 PAM 配置，请检查服务器配置')
  }

  async retry(client: Client, username: string, rootPassword: string) {
    if (rootPassword && this.pending?.step !== 'finish') validateRootPassword(rootPassword)
    if (this.busy || !this.pending || username !== this.pending.username) throw new Error('当前会话没有可重试的初始化步骤')
    this.busy = true
    try {
      if (rootPassword && this.pending.step === 'save' && this.draft.read() !== rootPassword)
        return {...this.pending.result, pendingStep:this.pending.step}
      rootPassword=''
      return await this.register(client, this.pending)
    } finally { this.busy = false }
  }

  private async register(client: Client, pending: PendingKey): Promise<LinuxAccountResult> {
    try {
      if (pending.step === 'keys') {
        if (!await installKey(client,pending)) throw Error()
        pending.step = pending.result.sudo ? 'sudo' : 'port'
      }
      if (pending.step === 'sudo') {
        const setup = await execute(client,sudoSetup(pending.username,pending.uid,pending.namespace),Buffer.from(pending.publicKeys.join('\n')+'\n'))
        if (setup.code !== 0) throw Error()
        pending.step = 'port'
      }
      const migratePort = pending.result.port !== this.portAccess.current
      if (pending.step === 'port' && !migratePort) pending.step = 'verify'
      if (pending.step === 'port') {
        for (let attempt=0; attempt<10; attempt++) {
          const reply = await execute(client,portCommand(pending.result.port!,false),Buffer.alloc(0),4096,120000)
          if (reply.code === 42) {
            pending.result.port = randomSshPort(this.portAccess.current)
            continue
          }
          this.checkPortChange(reply)
          pending.step = 'verify'
          break
        }
        if (pending.step === 'port') throw new Error('未找到可用的新 SSH 端口，请重试')
      }
      const port = pending.result.port!
      let loginVerified = false
      if (pending.step === 'verify') {
        for(const key of pending.publicKeys)await this.portAccess.probe(port,pending.username,key)
        if (migratePort) {
          await this.portAccess.login(port,pending.username,pending.result.credentialIds)
          loginVerified = true
        }
        pending.step = 'root'
      }
      if (pending.step === 'root') {
        const input = Buffer.from('root:'+this.draft.read()+'\n')
        const rotation = await execute(client,`[ "$(id -u ${pending.username})" = "${pending.uid}" ] && chpasswd`,input)
        if (rotation.code !== 0) throw Error()
        pending.step = 'save'
      }
      if (pending.step === 'save') {
        await this.saveRoot(this.draft.read(),{port,username:pending.username,credentialIds:pending.result.credentialIds})
        this.draft.clear()
        pending.step = 'finish'
      }
      if (migratePort) {
        if (!loginVerified) await this.portAccess.login(port,pending.username,pending.result.credentialIds)
        this.checkPortChange(await execute(client,portCommand(port,true),Buffer.alloc(0),4096,120000))
      }
      this.pending = undefined
      return {...pending.result,keyStatus:'installed'}
    } catch (error) {
      const detail = ['port','verify','finish'].includes(pending.step) && error instanceof Error ? error.message : undefined
      return {...pending.result,detail,keyStatus:pending.step === 'keys' ? 'retry' : 'installed',pendingStep:pending.step}
    }
  }
  private checkPortChange({code,output}:{code:number;output:string}) {
    if (code === 0) return
    if (code === 46) throw new Error(output || '无法确认防火墙状态，请检查 UFW 和 firewalld 后重试')
    if (code === 48) throw new Error('旧 SSH 监听已关闭，专用防火墙规则清理未完成，可在本会话重试。'+output)
    if (code === 47) throw new Error('防火墙回滚未完成，请在原会话核对新端口规则')
    if (code === 41) throw new Error('SSH 当前监听配置存在冲突，请检查 Port 和 ListenAddress')
    if (code === 43) throw new Error('无法安全重载当前 SSH 服务，请检查 sshd 服务或 socket 激活配置')
    if (code === 45) throw new Error('SSH 配置已还原，服务重载失败，请在当前会话检查监听状态')
    throw new Error('SSH 端口配置未生效，请检查 sshd、端口权限和 SELinux 策略')
  }

}
