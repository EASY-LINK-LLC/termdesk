import { transform } from './transform'
import { formatDocument, formatIds } from './format'
import { imageTool } from './images'
import type { ToolFields } from '../../../shared/toolbox'

self.onmessage = async (event: MessageEvent<{ id: string; fields: ToolFields; file?: File }>) => {
  const { id, fields, file } = event.data
  try {
    if (['qr', 'scan', 'compress'].includes(id)) {
      self.postMessage(await imageTool(id, fields, file))
      return
    }
    const text = await (formatIds.includes(id) ? formatDocument(id, fields) : transform(id, fields, file))
    if (text.length > 4 * 1024 * 1024) throw Error('输出超过 4 MiB，请缩小输入范围')
    self.postMessage({ text })
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message.slice(0, 220) : '请检查输入格式' })
  }
}
