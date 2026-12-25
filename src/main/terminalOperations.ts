import { execute } from './linuxAccount'
import { validLinuxUsername } from '../shared/linuxAccount'
import { randomUUID, createHash } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import type { Client, ClientChannel } from 'ssh2'

export interface TerminalCapture {
  output(chunk: Buffer): Buffer
}

// The independent UID check establishes privilege. The prompt check also avoids
// submitting a command into a shell that is collecting a continuation or heredoc.
export function atShellPrompt(line: string) {
  const promptEnd = /\x1b\](?:133|633);B(?:\x07|\x1b\\)/.exec(line)
  if (promptEnd) return !stripVTControlCharacters(line.slice(promptEnd.index + promptEnd[0].length)).trim()
  return /[#$%]\s*$/.test(stripVTControlCharacters(line))
}

// The command is built by the main process. Keep the foreground shell's echo
// and our command output out of the terminal, while retaining unrelated lines.
export function runTerminalCommand(channel:ClientChannel, signal:AbortSignal, query:string,
  ready:(capture:TerminalCapture)=>void, timeout:number):Promise<{code:number;output:string}> {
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
    const label = '终端运维操作'
    const cancel = () => finish(new Error(label+'已取消'))
    // Once submitted, drain through the receipt even on cancellation. Sending
    // Ctrl+C or releasing the input lock early could affect a different command.
    const abort = () => { if (!dispatched) cancel() }
    let dispatched = false
    const closed = () => finish(new Error('终端已断开，请重新连接'))
    const timer = setTimeout(() => finish(new Error(label+'超时，请核对远端执行状态')), timeout)
    signal.addEventListener('abort', abort, { once: true })
    channel.once('close', closed)
    channel.once('error', closed)
    ready({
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
      channel.write(command + '\r', (error?: Error | null) => { if (error) finish(new Error('终端通道写入失败')) })
    } catch { finish(new Error('终端通道写入失败')) }
  })
}

// Never put operation arguments or script contents in the interactive command.
export async function withVerifiedTerminalScript<T>(client: Client, user: string, script: string, signal: AbortSignal, run:(command:string)=>Promise<T>) {
  signal.throwIfAborted()
  if(!validLinuxUsername(user))throw new Error('无法核对 SSH 登录账号')
  const digest = createHash('sha256').update(script).digest('hex')
  const staged = await execute(client, `umask 077; f=$(mktemp /tmp/termdesk-op.XXXXXXXXXXXX) || exit 1; cat > "$f" && printf '%s' "$f" || { rm -f -- "$f"; exit 1; }`, Buffer.from(script))
  const file = staged.output
  if (staged.code !== 0 || !/^\/tmp\/termdesk-op\.[a-zA-Z0-9]{12}$/.test(file)) throw new Error('无法准备终端运维操作')
  try {
    signal.throwIfAborted()
    const apply = [
      'set -eu', 'export PATH=/usr/sbin:/usr/bin:/sbin:/bin',
      '[ "$(id -u)" = 0 ] || exit 20',
      'work=$(mktemp /run/termdesk-op.XXXXXXXX)',
      'trap "rm -f -- \\"$work\\"" EXIT',
      `timeout 5 runuser -u "$1" -- head -c ${Buffer.byteLength(script)+1} ${file} > "$work"`,
      `printf "%s  %s\\n" ${digest} "$work" | sha256sum -c --status || exit 31`,
      '/bin/sh "$work" </dev/null'
    ].join('; ')
    const loginArg = "'" + user.replaceAll("'", "'\\''") + "'"
    const quotedApply = "'" + apply.replaceAll("'", "'\\''") + "'"
    return await run(`/bin/sh -c ${quotedApply} sh ${loginArg}`)
  } finally {
    await execute(client, 'rm -f -- '+file, Buffer.alloc(0)).catch(() => {})
  }
}
