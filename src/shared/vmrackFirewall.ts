import {isIPv4Address,isIPv6Address} from './terminalAddresses'

export const firewallProtocols=['未指定','全部协议','TCP','UDP','ICMP','HTTP','HTTPS','SSH']
export type RuleDirection='1'|'2'
export interface FirewallRule {
  direction:RuleDirection
  protocol:string
  port_range:string
  cidr:string
  description:string
}
export type FirewallCommand=
  | {type:'create';rule:FirewallRule}
  | {type:'update';id:string;rule:FirewallRule}
  | {type:'delete';id:string}
  | {type:'unbind';id:string;resourceType:'1'}

export function ruleErrors(rule:FirewallRule){
  const errors:Partial<Record<keyof FirewallRule,string>>={}
  if(rule.direction!=='1'&&rule.direction!=='2')errors.direction='规则方向无效'
  if(!/^[1-7]$/.test(rule.protocol))errors.protocol='请选择协议'
  if(rule.protocol==='1'||rule.protocol==='4'){
    if(rule.port_range!=='-1/-1')errors.port_range='该协议不指定端口'
  }else{
    const match=/^([1-9]\d{0,4})(?:[-/]([1-9]\d{0,4}))?$/.exec(rule.port_range)
    if(!match||Number(match[1])>Number(match[2]??match[1])||Number(match[2]??match[1])>65535)
      errors.port_range='请输入 1–65535 之间的端口或范围，如 80-443'
  }
  const [address,prefix,...rest]=rule.cidr.split('/')
  const bits=isIPv4Address(address)?32:!address.includes('%')&&isIPv6Address(address)?128:0
  if(!bits||rest.length||!/^(0|[1-9]\d{0,2})$/.test(prefix)||Number(prefix)>bits)
    errors.cidr='请输入有效的 CIDR，如 192.0.2.0/24'
  if([...rule.description].length>20)errors.description='备注最多 20 个字符'
  return errors
}
