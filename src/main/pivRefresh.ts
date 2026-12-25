import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import type { CardStatus, PivOperation } from '../shared/pivCard'

const execute = promisify(execFile)
const agent = '/System/Library/Frameworks/CryptoTokenKit.framework/ctkd'

async function read(file:string, args:string[], signal:AbortSignal) {
  const {stdout} = await execute(file, args, {
    signal, timeout:2000, maxBuffer:512*1024, encoding:'utf8', env:{LC_ALL:'C', PATH:'/usr/bin:/bin:/usr/sbin:/sbin'},
  })
  return stdout
}

// Only the keychain view tells us what a browser can see. A renewed
// certificate can have the same label and public key as the previous one.
export function macCardState(report:string, fingerprint:string) {
  const rows = JSON.parse(report).SPSmartCardsDataType
  if (!Array.isArray(rows)) return 'unknown'
  const readers = rows.find(row=>row._name==='READERS')
  const cards = rows.find(row=>row._name==='AVAIL_SMARTCARDS_KEYCHAIN')?._items
  if (!readers || !Array.isArray(cards)) return 'unknown'
  const names = Object.entries(readers).filter(([key])=>key!=='_name')
  if (names.length!==1 || !/^Yubico YubiKey\b/i.test(String(names[0][1]))) return 'unknown'
  let piv = false
  for (const card of cards) {
    if (card._name==='com.apple.setoken' || card._name==='com.apple.setoken:aks') continue
    if (piv || !/^com\.apple\.pivtoken:.+/.test(card._name)) return 'unknown'
    piv = true
    for (const [key,entry] of Object.entries(card)) {
      if (key==='_name') continue
      const pem = typeof entry==='string' && entry.match(/-----BEGIN CERTIFICATE-----([A-Za-z0-9+/=\s]+)-----END CERTIFICATE-----/)
      if (!pem) return 'unknown'
      if (createHash('sha256').update(Buffer.from(pem[1],'base64')).digest('hex')===fingerprint) return 'ready'
    }
  }
  return 'stale'
}

// Never signal the system reader daemon (-st), another user, or an
// arbitrary PID supplied by the renderer. No sudo or persistent settings.
export function userAgentPID(listing:string) {
  if (!listing.includes('"Label" = "com.apple.ctkd";') || !listing.includes('"Program" = "'+agent+'";')) return
  const pid = Number(listing.match(/^\s*"PID" = (\d+);/m)?.[1])
  if (Number.isSafeInteger(pid) && pid>1) return pid
}

const mac = {
  platform:process.platform,
  async check(hash:string, signal:AbortSignal) {
    const report = await read('/usr/sbin/system_profiler',['SPSmartCardsDataType','-json'],signal)
    return macCardState(report,hash)
  },
  async reload(signal:AbortSignal) {
    const uid = process.getuid?.()
    if (!uid || uid!==process.geteuid?.()) return false
    const pid = userAgentPID(await read('/bin/launchctl',['list','com.apple.ctkd'],signal))
    if (!pid) return false
    const command = await read('/bin/ps',['-p',String(pid),'-o','uid=,args='],signal)
    if (command.trim().replace(/\s+/g,' ')!==uid+' '+agent+' -tw') return false
    signal.throwIfAborted()
    return process.kill(pid,'SIGTERM')
  },
}

// Run after the helper released its PC/SC session. Refresh is best effort:
// never undo a verified write or ask the caller to repeat it.
export async function refreshLoginCard(operation:PivOperation, result:CardStatus, signal:AbortSignal,
  inspect9A:(signal:AbortSignal)=>Promise<CardStatus>, host=mac):Promise<CardStatus['macLogin']> {
  if (host.platform!=='darwin' || !['generate','selfsign','import','repair'].includes(operation)) return
  if (!result.addedObjects && (operation==='repair' || result.slot!=='9A' || !result.previous)) return
  const deadline = AbortSignal.any([signal,AbortSignal.timeout(6500)])
  try {
    deadline.throwIfAborted()
    const login = result.slot==='9A' && !result.slotError ? result : await inspect9A(deadline)
    if (login.serial!==result.serial || login.slot!=='9A' || login.slotError) return 'reinsert'
    if (!login.previous) return
    if (!/^[0-9a-f]{64}$/.test(login.previous)) return 'reinsert'
    for (const wait of [0,350]) {
      if (wait) await delay(wait,undefined,{signal:deadline})
      const state = await host.check(login.previous,deadline)
      if (state==='ready') return 'ready'
      if (state!=='stale') return 'reinsert'
    }
    // A user can remove or exchange the card while macOS is enumerating.
    deadline.throwIfAborted()
    const current = await inspect9A(deadline)
    if (current.serial!==login.serial || current.slot!=='9A' || current.slotError ||
        current.previous!==login.previous || current.missingObjects || current.objectReadError) return 'reinsert'
    deadline.throwIfAborted()
    if (!await host.reload(deadline)) return 'reinsert'
    for (const wait of [300,500,900]) {
      await delay(wait,undefined,{signal:deadline})
      if (await host.check(login.previous,deadline)==='ready') return 'ready'
    }
  } catch {
    // Do not expose subprocess output (certificate or device information).
  }
  return 'reinsert'
}
