import { app, dialog, type BrowserWindow } from 'electron'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RdpRuntime } from './rdp'

export function rdpPortScript(current: number, next: number) {
  if (![current, next].every(port => Number.isInteger(port) && port >= 1 && port <= 65535) || current === next)
    throw new Error('请输入与当前端口不同的有效 RDP 端口（1 到 65535）')
  return '\uFEFF' + String.raw`$ErrorActionPreference = 'Stop'
$expected = ${current}
$newPort = ${next}
$key = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations\RDP-Tcp'
$result = 0
try {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  if (-not ([Security.Principal.WindowsPrincipal]::new($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw '请在以管理员身份打开的 PowerShell 中运行此脚本。'
  }
  $currentPort = (Get-ItemProperty -LiteralPath $key -Name PortNumber).PortNumber
  if ($currentPort -ne $expected) { throw "当前配置的 RDP 监听端口为 $currentPort，与连接端口 $expected 不同。请检查端口映射或待生效的更改。未修改设置。" }
  $network = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties()
  if ($newPort -in @($network.GetActiveTcpListeners().Port) -or $newPort -in @($network.GetActiveUdpListeners().Port)) {
    throw "端口 $newPort 已被占用。未修改设置。"
  }
  Write-Host "将 $env:COMPUTERNAME 的 RDP 端口从 $currentPort 改为 $newPort。此脚本不会修改防火墙或重启服务器。"
  Write-Host '请先按现有访问范围放行新端口，检查云安全组和端口映射，并确认可以通过服务器控制台恢复。'
  if ((Read-Host "输入新端口 $newPort 确认，直接回车取消") -ne [string]$newPort) { throw '已取消。未修改设置。' }
  Set-ItemProperty -LiteralPath $key -Name PortNumber -Value ([int]$newPort)
  if ((Get-ItemProperty -LiteralPath $key -Name PortNumber).PortNumber -ne $newPort) { throw '无法确认端口配置，请检查注册表后再重启。' }
  Write-Host "端口配置已保存。请在方便时重启 Windows，再通过新端口验证连接，并更新 TermDesk 主机端口。"
} catch {
  Write-Host $_.Exception.Message -ForegroundColor Red
  $result = 1
}
[void](Read-Host '按回车退出')
exit $result
`.replace(/\r?\n/g, '\r\n')
}

const remove = (dir: string) => rm(dir, { recursive: true, force: true }).catch(() => {})
export class RdpPortSettings {
  private directories = new Map<string, string>()
  constructor(private window: BrowserWindow) {}
  end(id: string) {
    const dir = this.directories.get(id)
    if (dir) { this.directories.delete(id); void remove(dir) }
  }
  dispose() { for (const id of this.directories.keys()) this.end(id) }
  async deliver(runtime: RdpRuntime, id: string, port: number, delivery: 'send'|'save', guard: () => void) {
    const current = () => { guard(); return runtime.invoke('connected-port', id) }
    const script = rdpPortScript(current(), port)
    const filename = 'Set-RdpPort-' + port + '.ps1'
    if (delivery === 'save') {
      const target = await dialog.showSaveDialog(this.window, { title: '保存 RDP 端口脚本', defaultPath: filename, filters: [{name:'PowerShell',extensions:['ps1']}] })
      if (target.canceled || !target.filePath) return false
      current()
      await writeFile(target.filePath, script, {mode:0o600})
    } else if (delivery === 'send') {
      const dir = await mkdtemp(join(app.getPath('temp'), 'termdesk-rdp-port-'))
      try {
        const path = join(dir, filename)
        await writeFile(path, script, {mode:0o600})
        current()
        await runtime.invoke('send-local-files', {id, paths:[path]})
        current()
        this.end(id)
        this.directories.set(id, dir)
      } catch (error) { await remove(dir); throw error }
    } else throw new Error('无效的端口脚本操作')
    return true
  }
}
