import { SerialPortStream } from '@serialport/stream'
import type { AutoDetectTypes } from '@serialport/bindings-cpp'
import { isSerialPath, parseSerialSettings, type SerialEvent } from '../shared/serial'

const loadBinding = async () => (await import('@serialport/bindings-cpp')).autoDetect()
type SerialBinding = {list(): Promise<{path: string}[]>; open: AutoDetectTypes['open']}
type Entry = {port?: SerialPortStream; ready: boolean}

export class SerialSessions {
  private entries = new Map<string, Entry>()
  private monitor?: ReturnType<typeof setTimeout>
  private checkingDevices = false

  constructor(private send: (event: SerialEvent) => void, private binding: () => Promise<SerialBinding> = loadBinding) {}

  async list() {
    const devices = await (await this.binding()).list()
    return devices.map(device => device.path).filter(isSerialPath)
  }

  async open(id: string, path: string, options: unknown, checkAccess: () => void) {
    if (!isSerialPath(path)) throw new Error('串口设备路径无效')
    const {baudRate, dataBits, stopBits, parity, flowControl} = parseSerialSettings(options)
    if (this.entries.has(id) || this.entries.size >= 32) throw new Error('串口会话已存在或数量已达上限')
    const entry: Entry = {ready: false}
    this.entries.set(id, entry)
    const current = () => this.entries.get(id) === entry
    try {
      const binding = await this.binding()
      const devices = await binding.list()
      const device = devices.find(device => device.path === path || /^COM/i.test(path) && device.path.toUpperCase() === path.toUpperCase())
      if (!device) throw new Error('未找到串口设备，请检查连接并确认主机配置中的设备名称')
      checkAccess()
      if (!current()) throw new Error('串口连接已取消')
      const port = new SerialPortStream({binding, path: device.path, autoOpen: false, lock: true, baudRate, dataBits, stopBits, parity,
        rtscts: flowControl === 'hardware', xon: flowControl === 'software', xoff: flowControl === 'software'})
      entry.port = port
      const ended = (error?: Error) => {
        if (!current()) return
        this.close(id)
        this.send({id, type: 'closed', message: error?.message || '串口连接已断开'})
      }
      port.on('error', ended)
      port.once('close', ended)
      port.once('end', () => ended())
      port.on('data', (data: Buffer) => {
        if (current()) this.send({id, type: 'data', data: Uint8Array.from(data)})
      })
      await new Promise<void>((resolve, reject) => port.open(error => error ? reject(error) : resolve()))
      if (!current()) {
        if (port.isOpen) port.close()
        throw new Error('串口连接已取消')
      }
      checkAccess()
      entry.ready = true
      this.scheduleDeviceCheck()
    } catch (error) {
      if (current()) this.close(id)
      throw error
    }
  }

  // Some drivers keep the handle open when an idle device disappears.
  private scheduleDeviceCheck() {
    if (this.monitor || this.checkingDevices || !this.entries.size) return
    this.monitor = setTimeout(async () => {
      this.monitor = undefined
      this.checkingDevices = true
      const active = [...this.entries].filter(([,entry]) => entry.ready)
      try {
        const paths = new Set(await this.list())
        for (const [id, entry] of active) {
          if (this.entries.get(id) !== entry || !entry.port || paths.has(entry.port.path)) continue
          this.close(id)
          this.send({id, type:'closed', message:'串口设备已断开，请重新插入后连接'})
        }
      } catch { /* A failed enumeration does not establish that a device was removed. */ }
      finally {
        this.checkingDevices = false
        this.scheduleDeviceCheck()
      }
    }, 3000)
    this.monitor.unref()
  }

  async write(id: string, data: unknown) {
    const entry = this.entries.get(id)
    if (!entry?.ready || !entry.port?.isOpen) throw new Error('串口未连接')
    if (typeof data !== 'string' || Buffer.byteLength(data) > 1048576) throw new Error('单次串口输入不能超过 1 MB')
    const port = entry.port
    await new Promise<void>((resolve, reject) => port.write(data, error => error ? reject(error) : resolve()))
  }

  close(id: string) {
    const entry = this.entries.get(id)
    this.entries.delete(id)
    if (!this.entries.size) {
      clearTimeout(this.monitor)
      this.monitor = undefined
    }
    if (entry?.port?.isOpen) entry.port.close()
  }

  closeAll() {
    for (const id of this.entries.keys()) this.close(id)
  }
}
