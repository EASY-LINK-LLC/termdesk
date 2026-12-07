/** Software RGBA dirty-rectangle presentation for the isolated RDP prototype. */
export interface RdpFrame {
  seq: number
  rect: { x: number; y: number; width: number; height: number }
  width: number
  height: number
  stride: number
  format: 'rgba'
  data: Uint8Array
}

export interface FramePresentation {
  seq: number
  renderMs: number
  desktopWidth: number
  desktopHeight: number
}

export class FrameError extends Error {
  constructor(readonly code: string, message: string) {
    super(message)
    this.name = 'FrameError'
  }
}

const MAX_DIMENSION = 8192
// This is a prototype backing-store budget, not a claim of general 8K support.
const MAX_PIXELS = 16_777_216
const MAX_FRAME_BYTES = MAX_PIXELS * 4

const integer = (value: unknown): value is number => Number.isSafeInteger(value)
const positive = (value: unknown): value is number => integer(value) && value > 0

export function validateFrame(value: unknown): asserts value is RdpFrame {
  if (!value || typeof value !== 'object') throw new FrameError('invalid-frame', '帧结构无效')
  const frame = value as Partial<RdpFrame>
  if (!integer(frame.seq) || frame.seq < 0 || frame.format !== 'rgba') {
    throw new FrameError('invalid-frame', '帧序号或像素格式无效')
  }
  if (!positive(frame.width) || !positive(frame.height)) {
    throw new FrameError('invalid-frame', '远程桌面尺寸无效')
  }
  if (frame.width > MAX_DIMENSION || frame.height > MAX_DIMENSION || frame.width * frame.height > MAX_PIXELS) {
    throw new FrameError('frame-budget', '远程桌面超过原型的像素预算')
  }
  const rect = frame.rect
  if (!rect || !integer(rect.x) || !integer(rect.y) || rect.x < 0 || rect.y < 0 || !positive(rect.width) || !positive(rect.height)) {
    throw new FrameError('invalid-frame', '帧更新区域无效')
  }
  if (rect.x + rect.width > frame.width || rect.y + rect.height > frame.height) {
    throw new FrameError('invalid-frame', '帧更新区域超出远程桌面')
  }
  if (!integer(frame.stride) || frame.stride !== rect.width * 4) {
    throw new FrameError('invalid-frame', '帧行跨度无效')
  }
  const expectedBytes = frame.stride * rect.height
  if (expectedBytes > MAX_FRAME_BYTES) throw new FrameError('frame-budget', '帧数据超过原型的内存预算')
  if (!(frame.data instanceof Uint8Array) || frame.data.byteLength !== expectedBytes) {
    throw new FrameError('invalid-frame', '帧字节数无效')
  }
}

/**
 * Keep one presenter and its canvas mounted per session, including hidden tabs.
 * Every received dirty rectangle must be applied to preserve its delta baseline.
 * The caller owns the acknowledgement and session lifecycle.
 */
export class DirtyRectPresenter {
  private readonly context: CanvasRenderingContext2D
  private initialized = false
  private lastSequence = -1
  private desktopWidth = 0
  private desktopHeight = 0

  constructor(private readonly canvas: HTMLCanvasElement) {
    const context = canvas.getContext('2d', { alpha: false, desynchronized: true })
    if (!context) throw new FrameError('canvas-unavailable', '无法创建远程桌面绘制上下文')
    this.context = context
  }

  present(value: RdpFrame): FramePresentation {
    const started = performance.now()
    validateFrame(value)
    if (value.seq <= this.lastSequence) throw new FrameError('frame-order', '帧顺序无效')
    const changedSize = value.width !== this.desktopWidth || value.height !== this.desktopHeight
    const fullFrame = value.rect.x === 0 && value.rect.y === 0 && value.rect.width === value.width && value.rect.height === value.height
    if ((!this.initialized || changedSize) && !fullFrame) {
      throw new FrameError('full-frame-required', '首帧或桌面尺寸变化后需要完整帧')
    }

    try {
      // Copy only this dirty rectangle, including when the canvas is not visible.
      // A local ArrayBuffer also avoids retaining an IPC buffer or SharedArrayBuffer.
      const rgba = new Uint8ClampedArray(value.data.byteLength)
      rgba.set(value.data)
      const image = new ImageData(rgba, value.rect.width, value.rect.height)
      if (!this.initialized || changedSize) {
        this.canvas.width = value.width
        this.canvas.height = value.height
        this.context.clearRect(0, 0, value.width, value.height)
      }
      this.context.putImageData(image, value.rect.x, value.rect.y)
    } catch {
      throw new FrameError('paint-failed', '远程桌面帧绘制失败')
    }

    this.initialized = true
    this.lastSequence = value.seq
    this.desktopWidth = value.width
    this.desktopHeight = value.height
    return {
      seq: value.seq,
      renderMs: Math.max(0, performance.now() - started),
      desktopWidth: value.width,
      desktopHeight: value.height,
    }
  }
}
