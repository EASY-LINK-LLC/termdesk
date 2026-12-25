import {loginChannelErrors, type HostProof, type LoginRequest} from './rdpLogin'
import type { SessionState } from '../shared/ssh'
import type { FidoAgent } from './fidoAgent'
import type { HostKeyProof } from './rdpLogin'
import { sudoChallenge, sudoNamespace } from './sudoAgent'
import { rdpLocalOnly, modeError, modeBusy, modeChanged } from '../shared/fido'

// Restrict device errors to diagnostics supplied by the local reader.
const deviceMessages = new Set([
  rdpLocalOnly, modeError, modeBusy, modeChanged,
  '共享已开启，未检测到 YubiKey，请检查读卡器和 FIDO over CCID','无法使用共享读卡器，请检查 YubiKey 的 FIDO over CCID 设置',
  '无法访问 Windows 智能卡服务，请检查 Smart Card（SCardSvr）服务后重试。','共享读卡器返回的凭据无效',
  '远程登录组件不可用，请更新两端 TermDesk 并重连 RDP',
  ...loginChannelErrors.values(),'请使用远程 Windows 中已安装的 TermDesk',
  'FIDO2 PIN 错误', 'FIDO2 PIN 已锁定', '请重新插拔 YubiKey 后再试', '等待触摸超时',
  '当前 YubiKey 上没有所选 SSH 凭据', '当前 YubiKey 未匹配这台主机的登录钥匙',
  'YubiKey 已更换，请重新读取钥匙', 'YubiKey 已断开，请重新插入后再试', '未检测到 YubiKey',
  '未检测到可用的 YubiKey，请检查连接和 FIDO2 接口', '请只插入本次要操作的一把 YubiKey',
  'YubiKey 正在准备，请稍后重试', '另一项 YubiKey 操作正在进行，请在完成后重试',
  'YubiKey 操作已取消', '已取消 YubiKey 操作', '钥匙签名与已保存的公钥不匹配',
  'YubiKey 拒绝了操作，请在提示时触摸钥匙并检查设备策略',
  'YubiKey 未完成本次登录要求的验证', 'YubiKey 操作中断，请重新读取钥匙确认状态',
  '无法访问 YubiKey，请检查设备和 FIDO2 接口后重新读取', '请先在「新增 FIDO2」中设置 PIN',
  '此钥匙不支持 FIDO2 PIN', '请先使用 Yubico Authenticator 更改 FIDO2 PIN',
  '内置 FIDO2 运行组件缺失，请重新安装 TermDesk', '缺少 FIDO2 运行组件，请按 TermDesk 凭据文档安装',
  'FIDO2 运行组件不完整，请按凭据文档安装依赖',
  'TermDesk YubiKey 服务连接失败，请检查服务是否运行，并在本机已解锁的 Windows 桌面重试。'
])

type Failure = Error & {level?:string; code?:string}
export class SshLogin {
  remoteSudo?:FidoAgent['signRequest']
  hostProofs:HostKeyProof[]=[]
  private attempted = false
  private partial = false
  private keyUnavailable = false
  private changed = false
  constructor(private method:'password'|'publickey'|'agent', private device?:FidoAgent) {}

  // ssh2 gives us null on the first call. Keep the existing one-time PIN retry
  // in FidoAgent, but never retry a factor that the server already accepted.
  next = (methods:string[]|null, partial:boolean) => {
    const first = !this.attempted
    this.attempted = true
    this.partial = partial
    this.keyUnavailable = !!methods?.length && !methods.includes('publickey')
    if (partial) return false
    if (this.device) return this.device.nextAuthentication(methods,partial)
    return first ? this.method : false
  }
  // Each SSH connection must supply its own first key exchange and verified host key.
  remoteProof(target:Pick<LoginRequest,'address'|'port'|'username'|'mode'>, trustedKey:()=>Buffer|undefined) {
    const agent=this.device
    if(!agent?.selectedIdentity.remoteLogin)return {}
    let proof:HostProof|undefined
    const request=()=>{
      const {remoteRoute,publicKey}=agent.selectedIdentity
      if(!remoteRoute || !proof || !trustedKey()?.equals(Buffer.from(proof.hostKey,'base64')))throw new Error('无法验证 SSH 握手')
      return {...proof,...target,route:remoteRoute,publicKey}
    }
    const select=agent.selectedIdentity.remoteSelect
    if(select)agent.selectRemote=(_,signal)=>select(request(),signal)
    agent.signRequest=async(data,signal)=>{
      const {remoteLogin,remoteSudo}=agent.selectedIdentity
      if(!remoteLogin)throw new Error('无法验证 SSH 握手')
      const selected=request()
      const signature=await remoteLogin(selected,data,signal,agent.retryingWithPin)
      signal.throwIfAborted()
      if(selected.route==='mac'&&selected.mode==='terminal'&&remoteSudo){
        this.remoteSudo=(challenge,operation)=>{
          const matches=(key:string)=>sudoChallenge(challenge,sudoNamespace(Buffer.from(key,'base64'),selected.username))
          if(matches(selected.hostKey))return remoteSudo(selected,challenge,operation)
          const primary=this.hostProofs.find(p=>p.hostKey===selected.hostKey)
          const enrolled=this.hostProofs.find(p=>matches(p.hostKey))
          if(!primary||!enrolled)throw new Error('缺少提权登记主机密钥的会话证明')
          return remoteSudo(selected,challenge,operation,[primary,enrolled])
        }
      }
      return signature
    }
    return {onTermDeskHostProof:(value:HostProof)=>{proof??=value}}
  }
  pin(expected:Buffer) {
    return (key:Buffer) => {
      this.changed = !key.equals(expected)
      return !this.changed
    }
  }
  failure(error?:Failure, state?:SessionState) {
    if (this.changed) return '目标服务器指纹与当前 SSH 会话不一致，已停止验证。请核对目标主机'
    if (error?.level==='agent' && this.device)
      return deviceMessages.has(error.message) ? error.message : 'YubiKey 验证未完成，请检查设备和授权状态'
    if (this.partial) return 'SSH 服务器要求额外认证，尚未完成登录'
    if (error?.level==='client-authentication') {
      if (this.device?.signed) return 'YubiKey 已签名，但 SSH 登录未通过，请核对服务器认证策略'
      if (this.method!=='password' && this.keyUnavailable) return '当前 SSH 登录步骤不支持公钥认证，请核对账号和登录策略'
      if (this.device) return 'SSH 服务未确认 YubiKey 公钥，请核对目标账号和已授权的公钥'
      if (this.method==='agent') return 'SSH 服务未确认公钥，请核对目标账号、公钥和登录策略'
      return '认证失败，请检查用户名、密码或私钥'
    }
    switch (error?.code) {
      case 'ENOTFOUND': case 'EAI_AGAIN': return '无法解析 SSH 主机地址，请检查域名和 DNS'
      case 'ECONNREFUSED': return 'TCP 连接被拒绝，请检查目标端口和 SSH 服务'
      case 'ENETUNREACH': case 'EHOSTUNREACH': return '无法到达 SSH 服务器，请检查网络和路由'
      case 'ETIMEDOUT': return 'TCP 连接超时，请检查网络、端口映射和防火墙'
      case 'ECONNRESET': case 'EPIPE': return 'SSH 连接已中断，请检查服务器状态'
    }
    if (error?.level==='client-timeout') {
      if (state==='connected') return 'SSH 连接超时，请检查网络和服务器状态'
      if (state==='verifying') return '等待服务器身份确认超时'
      if (this.device?.waitingForKey) return '等待 YubiKey 确认超时，请重试'
      if (this.attempted || state==='authenticating') return 'SSH 认证超时，请检查服务器响应及授权状态'
      return 'SSH 握手超时，请检查网络和 SSH 服务'
    }
    if (error?.level==='handshake') return 'SSH 握手失败，请核对服务器身份及双方支持的算法'
    if (!error || error.level==='protocol') return 'SSH 连接已中断，请检查服务器状态'
    return 'SSH 连接失败，请检查网络、认证信息或私钥格式'
  }
}
