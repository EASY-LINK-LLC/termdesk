import { ROOT_SESSION_REQUIRED, isRootPolicy, validLinuxUsername, type RootPolicy } from '../shared/linuxAccount'
import type { TerminalRunner } from './linuxAccount'
import rootScript from './ssh-root-policy.sh?raw'
import allowScript from './ssh-allow-users.sh?raw'
import updateScript from './ssh-config-update.sh?raw'

async function loginPolicy(run:TerminalRunner, script:string, migratedPort?:number) {
  if(migratedPort!==undefined && (!Number.isInteger(migratedPort)||migratedPort<20000||migratedPort>59999))throw new Error('无效的 SSH 端口')
  const {code,output}=await run('port='+(migratedPort??'')+'\n'+script+'\n'+updateScript,true)
  const errors:Record<number,string>={
    20:ROOT_SESSION_REQUIRED,
    31:'新账号身份已变化，请核对服务器上的本地账号和 UID',
    61:'请检查 SSH 主配置和当前连接信息',
    62:'SSH 配置或账号正在修改，请刷新后重试',
    63:'未找到可安全重载的 SSH 服务',
    64:'策略未生效，已还原 SSH 配置',
    65:'SSH 配置恢复未完成，请保留本会话并检查服务状态',
    66:'当前连接受其他 SSH 规则限制，请检查 Match 和 Include 配置'
  }
  if(code && errors[code])throw new Error(errors[code])
  return code ? '' : output.trim()
}

export async function rootLoginPolicy(run:TerminalRunner, policy?:RootPolicy, migratedPort?:number) {
  if(policy!==undefined && !isRootPolicy(policy))throw new Error('无效的 root 登录策略')
  const value=await loginPolicy(run,'policy='+(policy??'read')+'\n'+rootScript,migratedPort)
  if((isRootPolicy(value)||value==='forced-commands-only') && (!policy||value===policy))return value
  throw new Error('无法确认 root 登录策略，请刷新后核对')
}

export async function allowNewAccount(run:TerminalRunner, username:string, uid:string, migratedPort?:number) {
  if(!validLinuxUsername(username)||username==='root'||!/^[1-9]\d*$/.test(uid))throw new Error('新账号身份无效')
  const value=await loginPolicy(run,`policy=allowUsers\nuser=${username}\nuid=${uid}\n`+allowScript,migratedPort)
  if(value==='added'||value==='source'||value==='unchanged')return value
  throw new Error('无法确认 SSH 白名单，请检查 AllowUsers 和 SSH 服务后重试')
}
