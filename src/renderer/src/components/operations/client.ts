import type { OpsInput, OpsKind, OpsResponse } from '../../../../shared/operations'
export async function read<K extends OpsKind>(session:string,kind:K,input?:OpsInput[K]):Promise<OpsResponse[K]>{
  const ssh=window.termdesk?.ssh
  if(!ssh?.operation)throw new Error('请在桌面版中连接 SSH 会话')
  return ssh.operation(session,kind,input)
}
export function errorText(e:unknown){return e instanceof Error?e.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'操作失败，请重试'}
