import type { Client, ClientChannel } from 'ssh2'
import { parseHostSystem, type HostSystemId } from '../shared/hostSystem'

const MAX_OUTPUT = 16 * 1024
const TIMEOUT = 5000
const UNAME_SEPARATOR = '\n__TERMDESK_UNAME__\n'
// Fixed read-only command on the existing connection, separate from the user's PTY.
const COMMAND = "if [ -r /etc/os-release ]; then cat /etc/os-release; elif [ -r /usr/lib/os-release ]; then cat /usr/lib/os-release; fi 2>/dev/null; printf '\\n__TERMDESK_UNAME__\\n'; uname -s 2>/dev/null"

export function readRemoteSystem(client: Pick<Client, 'exec'>, signal: AbortSignal): Promise<HostSystemId | undefined> {
  return new Promise(resolve => {
    let done = false, bytes = 0, channel: ClientChannel | undefined, chunks: Buffer[] = []
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (system?: HostSystemId) => {
      if (done) return
      done = true; clearTimeout(timer); signal.removeEventListener('abort', cancel); chunks = []
      resolve(system)
    }
    const cancel = () => {
      finish()
      try { channel?.destroy() } catch { /* A rejected probe must not affect the SSH session. */ }
    }
    if (signal.aborted) { finish(); return }
    signal.addEventListener('abort', cancel, { once: true })
    timer = setTimeout(cancel, TIMEOUT); timer.unref()
    try {
      client.exec(COMMAND, (error, stream) => {
        if (error) { finish(); return }
        channel = stream
        // Keep an error listener even after cancellation, including late channel creation.
        stream.on('error', cancel)
        if (done || signal.aborted) { cancel(); return }
        const collect = (chunk: Buffer | string, stdout: boolean) => {
          if (done) return
          const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          bytes += data.length
          if (bytes > MAX_OUTPUT) { cancel(); return }
          if (stdout) chunks.push(data)
        }
        stream.on('data', (chunk: Buffer | string) => collect(chunk, true))
        stream.stderr.on('data', (chunk: Buffer | string) => collect(chunk, false))
        stream.once('close', (code: number | null) => {
          if (done) return
          if (code !== 0) { finish(); return }
          const text = Buffer.concat(chunks).toString('utf8'), separator = text.lastIndexOf(UNAME_SEPARATOR)
          finish(separator < 0 ? undefined : parseHostSystem(text.slice(0, separator), text.slice(separator + UNAME_SEPARATOR.length)))
        })
      })
    } catch { finish() }
  })
}
