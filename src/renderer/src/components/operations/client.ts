import type { OpsInput, OpsKind, OpsResponse } from '../../../../shared/operations'
export async function read<K extends OpsKind>(session:string,kind:K,input?:OpsInput[K]):Promise<OpsResponse[K]>{
  const ssh=window.termdesk?.ssh
  if(!ssh?.operation)throw new Error('请在桌面版中连接 SSH 会话')
  return ssh.operation(session,kind,input)
}
export function errorText(e:unknown){return e instanceof Error?e.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'操作失败，请重试'}

// A quick tool switch can remount the panel while its previous SSH read is still running.
// Share only that pending read. A later visit must check the current shell again.
const pendingFirewallReads = new Map<string,Promise<OpsResponse['firewall']>>()
export function readFirewallStatus(session:string) {
  const pending = pendingFirewallReads.get(session)
  if (pending) return pending
  const request = read(session,'firewall',{useTerminal:true}).finally(()=>pendingFirewallReads.delete(session))
  pendingFirewallReads.set(session,request)
  return request
}
