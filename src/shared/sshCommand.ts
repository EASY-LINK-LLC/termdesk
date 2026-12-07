import type { Host } from './model'

function commandArgument(value: string): string {
  // These characters expand inside double quotes in CMD or POSIX shells.
  if (!value || /[\u0000-\u001f\u007f"%!`$]/.test(value)) {
    throw new Error('用户名或地址包含命令行特殊字符，无法复制 SSH 命令')
  }
  if (/^[A-Za-z0-9_.:@-]+$/.test(value)) return value
  return '"' + value.replace(/\\+$/, slashes => slashes + slashes) + '"'
}

export function formatSshCommand(host: Pick<Host, 'username' | 'address' | 'port'>): string {
  const address = host.address.trim().replace(/^\[([^\]]+)\]$/, '$1')
  if (!Number.isInteger(host.port) || host.port < 1 || host.port > 65535) {
    throw new Error('主机端口无效，无法复制 SSH 命令')
  }
  // Separate login and destination so spaces, domain users and IPv6 stay unambiguous.
  return `ssh -p ${host.port} -l ${commandArgument(host.username)} -- ${commandArgument(address)}`
}
