import type { TerminalRunner } from './linuxAccount'
import { ALREADY_INITIALIZED } from '../shared/linuxAccount'
import script from './ssh-initialization.sh?raw'

export async function initializationUsed(run:TerminalRunner, claim=false) {
  const {code,output}=await run('action='+(claim?'claim':'read')+'\n'+script)
  const value=output.trim()
  if(code || (value!=='used' && value!=='available'))throw new Error('无法确认服务器的初始化状态，请检查权限后刷新')
  if(claim && value==='used')throw new Error(ALREADY_INITIALIZED)
  return value==='used'
}

export async function releaseInitialization(run:TerminalRunner) {
  const {code}=await run('action=release\n'+script)
  if(code)throw new Error('无法清除本次未开始的初始化标记，请检查服务器权限')
}
