import { isRootPolicy, type RootPolicy } from '../shared/linuxAccount'
import type { TerminalRunner } from './linuxAccount'
import script from './ssh-root-policy.sh?raw'

export async function rootLoginPolicy(run:TerminalRunner, policy?:RootPolicy, migratedPort?:number) {
  if(policy!==undefined && !isRootPolicy(policy))throw new Error('无效的 root 登录策略')
  if(migratedPort!==undefined && (!Number.isInteger(migratedPort)||migratedPort<20000||migratedPort>59999))throw new Error('无效的 SSH 端口')
  const {code,output}=await run('policy='+(policy??'read')+'\nport='+(migratedPort??'')+'\n'+script,true)
  const value=output.trim()
  if(!code && (isRootPolicy(value)||value==='forced-commands-only') && (!policy||value===policy))return value
  const errors:Record<number,string>={
    20:'请先在当前终端取得 root 权限',
    61:'请检查 SSH 主配置和当前连接信息',
    62:'SSH 配置正在修改或已变化，请刷新后重试',
    63:'未找到可安全重载的 SSH 服务',
    64:'策略未生效，已还原 SSH 配置',
    65:'SSH 配置恢复未完成，请保留本会话并检查服务状态',
    66:'当前连接受其他 SSH 规则限制，请检查 Match 和 Include 配置'
  }
  throw new Error(errors[code]??'无法确认 root 登录策略，请刷新后核对')
}
