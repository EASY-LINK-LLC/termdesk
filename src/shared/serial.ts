export interface SerialSettings {
  baudRate: number
  dataBits: 5 | 6 | 7 | 8
  stopBits: 1 | 2
  parity: 'none' | 'even' | 'odd'
  flowControl: 'none' | 'hardware' | 'software'
}

export const defaultSerialSettings: SerialSettings = {
  baudRate: 115200, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none'
}

export function parseSerialSettings(value: unknown): SerialSettings {
  const settings = value as SerialSettings | undefined
  if (!settings || !Number.isSafeInteger(settings.baudRate) || settings.baudRate < 1 || settings.baudRate > 4000000)
    throw new Error('波特率须为 1 到 4000000 之间的整数')
  if (![5, 6, 7, 8].includes(settings.dataBits) || ![1, 2].includes(settings.stopBits) ||
      !['none', 'even', 'odd'].includes(settings.parity) || !['none', 'hardware', 'software'].includes(settings.flowControl))
    throw new Error('串口通信参数无效')
  const {baudRate, dataBits, stopBits, parity, flowControl} = settings
  return {baudRate, dataBits, stopBits, parity, flowControl}
}

export function isSerialPath(path: unknown): path is string {
  return typeof path === 'string' && path.length <= 256 &&
    (/^COM[1-9]\d*$/i.test(path) || /^\/dev\/(?:cu\.|tty)[^/\s\x00-\x1f]+$/.test(path))
}

export type SerialEvent =
  | {id: string; type: 'data'; data: Uint8Array}
  | {id: string; type: 'closed'; message: string}

export interface SerialApi {
  list(): Promise<string[]>
  open(id: string, path: string, settings: SerialSettings): Promise<void>
  write(id: string, data: string): Promise<void>
  close(id: string): Promise<void>
  onEvent(callback: (event: SerialEvent) => void): () => void
}
