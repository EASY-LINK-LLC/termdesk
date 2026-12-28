import { encode } from 'uqr'
import jsQR from 'jsqr'
import { integer } from './security'
import type { ToolFields } from '../../../shared/toolbox'

export async function imageTool(id: string, f: ToolFields, file?: File) {
  if (id === 'qr') {
    if (!f.input || new TextEncoder().encode(f.input).length > 2300) throw Error('请输入 1–2300 字节的文本')
    const qr = encode(f.input, { border: 4, ecc: 'M' })
    const scale = Math.max(4, Math.ceil(360 / qr.size))
    const canvas = new OffscreenCanvas(qr.size * scale, qr.size * scale)
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.fillStyle = '#000'
    qr.data.forEach((row, y) =>
      row.forEach((bit, x) => {
        if (bit) ctx.fillRect(x * scale, y * scale, scale, scale)
      }),
    )
    return {
      image: await canvas.convertToBlob(),
      name: 'qrcode.png',
      text: canvas.width + ' × ' + canvas.height + ' · PNG',
    }
  }
  if (!file || !['image/png', 'image/webp', 'image/jpeg'].includes(file.type) || file.size > 32 * 1024 * 1024)
    throw Error('请选择不超过 32 MiB 的 PNG、JPEG 或 WebP 图片')
  const bitmap = await createImageBitmap(file)
  try {
    const { width, height } = bitmap
    if (width * height > 24000000 || Math.max(width, height) > 16384) throw Error('图片分辨率过大，请先缩小图片')
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d')!
    const jpeg = f.format === 'JPEG'
    if (jpeg) {
      ctx.fillStyle = 'white'
      ctx.fillRect(0, 0, width, height)
    }
    ctx.drawImage(bitmap, 0, 0)
    if (id === 'scan') {
      const code = jsQR(ctx.getImageData(0, 0, width, height).data, width, height)
      if (!code) throw Error('未识别到二维码，请使用清晰的图片')
      return { text: code.data }
    }
    const image = await canvas.convertToBlob({
      type: jpeg ? 'image/jpeg' : 'image/webp',
      quality: integer(f.quality, 1, 100) / 100,
    })
    const size = (n: number) => (n / 1024).toFixed(1) + ' KiB'
    const name = file.name.replace(/\.[^.]+$/, '') + '-compressed.' + (jpeg ? 'jpg' : 'webp')
    return {
      image,
      name,
      text:
        width +
        ' × ' +
        height +
        '  ·  ' +
        size(file.size) +
        ' → ' +
        size(image.size) +
        (image.size >= file.size ? '（体积未减小）' : ''),
    }
  } finally {
    bitmap.close()
  }
}
