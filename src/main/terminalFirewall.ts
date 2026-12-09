import { randomUUID } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import type { FirewallManager } from '../shared/operations'
import type { ClientChannel } from 'ssh2'

export interface FirewallTerminalCapture {
  interrupt(): void
  output(chunk: Buffer): Buffer
}

// The independent UID check establishes privilege. The prompt check also avoids
// submitting a command into a shell that is collecting a continuation or heredoc.
export function atFirewallShellPrompt(line: string) {
  const promptEnd = /\x1b\](?:133|633);B(?:\x07|\x1b\\)/.exec(line)
  if (promptEnd) return !stripVTControlCharacters(line.slice(promptEnd.index + promptEnd[0].length)).trim()
  return /[#$%]\s*$/.test(stripVTControlCharacters(line))
}

export async function readTerminalFirewall(channel: ClientChannel, signal: AbortSignal, manager: FirewallManager,
  ready: (capture: FirewallTerminalCapture) => void): Promise<string> {
  signal.throwIfAborted()
  const query = manager === 'firewalld'
    ? 'if firewall-cmd --state >/dev/null 2>&1; then firewall-cmd --list-all && printf "\\nTD_ZONES\\n" && firewall-cmd --list-all-zones && { policies=$(firewall-cmd --list-all-policies 2>/dev/null) && printf "\\nTD_POLICIES\\n%s\\n" "$policies" || :; }; else rc=$?; if [ "$rc" = 252 ] || { [ ! -S /run/dbus/system_bus_socket ] && [ ! -d /run/systemd/system ]; }; then printf "TD_OFFLINE\\n" && firewall-offline-cmd --list-all && printf "\\nTD_ZONES\\n" && firewall-offline-cmd --list-all-zones; else (exit "$rc"); fi; fi'
    : 'ufw status verbose'
  const {code,output} = await runTerminalCommand(channel,signal,query,ready,60000)
  if (code) throw new Error('读取防火墙失败：'+(output.slice(-300) || '退出码 '+code))
  const expected = manager === 'firewalld' ? /^[\w-]+(?: \([^\n]*\))?\n\s+target:/m : /^Status: (?:active|inactive)(?:\n|$)/
  if (!expected.test(output)) throw new Error('无法识别防火墙状态，请重新刷新')
  return output
}

// The command is built by the main process. Keep the foreground shell's echo
// and our command output out of the terminal, while retaining unrelated lines.
export function runTerminalCommand(channel:ClientChannel, signal:AbortSignal, query:string,
  ready:(capture:FirewallTerminalCapture)=>void, timeout:number, operation:'firewall'|'scan'|'tuning'|'nginx'|'software'|'account'='firewall'):Promise<{code:number;output:string}> {
  signal.throwIfAborted()
  const marker = 'TD_' + randomUUID().replaceAll('-', '')
  const prefix = marker + '|'
  const shell = `export PATH=/usr/sbin:/usr/bin:/sbin:/bin LC_ALL=C; printf "\\n%s\\n" ${marker}; { ${query}; printf "\\n%s:%d\\n" ${marker} "$?"; } 2>&1 | sed "s/^/${prefix}/"`
  const command = " /bin/sh -c '" + shell.replaceAll("'", "'\\''") + "'"
  return new Promise((resolve, reject) => {
    let phase: 'echo' | 'reading' | 'finished' = 'echo'
    let tail = ''
    let promptOnScreen = true
    let size = 0
    const byteLimit = 2 * 1024 * 1024
    const lines: string[] = []
    const end = new RegExp('^' + marker + ':(\\d+)$')
    const finish = (error?: Error, output = '', code = 0) => {
      if (phase === 'finished') return
      phase = 'finished'
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      channel.off('close', closed)
      channel.off('error', closed)
      if (error) reject(error)
      else resolve({code,output})
    }
    const label = operation === 'account' ? '账户配置' : operation === 'software' ? '软件管理操作' : operation === 'nginx' ? 'Nginx 操作' : operation === 'scan' ? '目录扫描' : operation === 'tuning' ? '参数优化' : '防火墙操作'
    const cancel = () => finish(new Error(label+'已取消'))
    // Locking the workspace can abort the request after a command has reached
    // the remote shell. Drain its tagged output until the final status arrives.
    const abort = () => {
      if (!dispatched) cancel()
      else if (operation === 'scan') {
        // Interrupt only our foreground scan. Firewall writes must finish and drain.
        if (!channel.destroyed) channel.write('\x03', () => {})
        cancel()
      }
    }
    let dispatched = false
    const closed = () => finish(new Error('终端已断开，请重新连接'))
    const timer = setTimeout(() => finish(new Error(label+'超时，请重新检查')), timeout)
    signal.addEventListener('abort', abort, { once: true })
    channel.once('close', closed)
    channel.once('error', closed)
    ready({
      interrupt: cancel,
      output(chunk) {
        if (phase === 'finished') return chunk
        // latin1 preserves the exact bytes across SSH packet boundaries.
        const input = tail + chunk.toString('latin1')
        const parts = input.split('\n')
        tail = parts.pop()!
        let visible = ''
        for (const [index, raw] of parts.entries()) {
          const line = raw.replace(/\r$/, '')
          if (phase === 'echo') {
            if (line === marker) phase = 'reading'
            continue
          }
          const prefixAt = line.indexOf(prefix)
          if (prefixAt < 0) {
            if (promptOnScreen) visible += '\r\n'
            promptOnScreen = false
            visible += raw + '\n'
            continue
          }
          visible += line.slice(0, prefixAt)
          const payload = line.slice(prefixAt + prefix.length)
          const match = end.exec(payload)
          if (!match) {
            size += payload.length + 1
            if (size <= byteLimit) lines.push(payload)
            continue
          }
          const status = Buffer.from(lines.join('\n'), 'latin1').toString('utf8').trim()
          if (signal.aborted) cancel()
          else if (size > byteLimit) finish(new Error(label+'输出超过 2 MiB'))
          else finish(undefined, status, Number(match[1]))
          // Redraw the returned prompt on its existing line after a silent read.
          if (promptOnScreen) visible += '\r\x1b[2K'
          return Buffer.from(visible + [...parts.slice(index + 1), tail].join('\n'), 'latin1')
        }
        if (tail.length > byteLimit) finish(new Error(label+'输出行过长'))
        return Buffer.from(visible, 'latin1')
      }
    })
    try {
      signal.throwIfAborted()
      dispatched = true
      channel.write(command + '\r', (error?: Error | null) => { if (error) finish(error) })
    } catch (error) { finish(error as Error) }
  })
}
