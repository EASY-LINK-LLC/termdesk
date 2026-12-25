import type { OpsInput, OpsKind, OpsResponse } from '../../../../shared/operations'
export async function read<K extends OpsKind>(session:string,kind:K,input?:OpsInput[K]):Promise<OpsResponse[K]>{
  const ssh=window.termdesk?.ssh
  if(!ssh?.operation)throw new Error('请在桌面版中连接 SSH 会话')
  return ssh.operation(session,kind,input)
}
export function errorText(e:unknown){return e instanceof Error?e.message.replace(/^Error invoking remote method '[^']+': Error: /,''):'操作失败，请重试'}

// A quick tool switch can remount the panel while its previous SSH read is still running.
// Share only that pending read. A later visit must check the current shell again.
const pendingFirewallReads = new Map<string,{root?:boolean; request:Promise<OpsResponse['firewall']>}>()
export function readFirewallStatus(session:string,root?:boolean) {
  const pending = pendingFirewallReads.get(session)
  if (pending && pending.root===root) return pending.request
  // The SSH backend allows one firewall read per session. Never share its
  // result across a privilege transition, even when a panel was remounted.
  const load=()=>read(session,'firewall')
  const request = (pending ? pending.request.then(load,load) : load()).finally(()=>{
    if(pendingFirewallReads.get(session)?.request===request)pendingFirewallReads.delete(session)
  })
  pendingFirewallReads.set(session,{root,request})
  return request
}
