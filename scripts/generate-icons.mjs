import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// Generate the original TermDesk terminal mark using macOS tools only.
// The resulting platform icons are committed so Windows packaging needs no tools.
// --from-png regenerates only platform containers from the existing source PNG.
if (process.platform !== 'darwin') throw new Error('Regenerating icons requires macOS (Swift and sips).')
if (process.argv.slice(2).some(argument => argument !== '--from-png')) throw new Error('Usage: node scripts/generate-icons.mjs [--from-png]')
const project = fileURLToPath(new URL('..', import.meta.url))
const output = join(project, 'build')
const temporary = mkdtempSync(join(tmpdir(), 'termdesk-icons-'))
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <defs><linearGradient id="background" x1="0" y1="0" x2="1" y2="1"><stop stop-color="#333453"/><stop offset="1" stop-color="#151620"/></linearGradient></defs>
  <rect x="64" y="64" width="896" height="896" rx="196" fill="url(#background)"/>
  <rect x="67" y="67" width="890" height="890" rx="193" fill="none" stroke="#8585f2" stroke-opacity=".52" stroke-width="6"/>
  <path d="M298 386 438 512 298 638 M516 638H730" fill="none" stroke="#f4f4ff" stroke-width="62" stroke-linecap="round" stroke-linejoin="round"/>
</svg>
`
const swift = `import AppKit
let size = 1024
guard CommandLine.arguments.count == 2,
      let bitmap = NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0),
      let graphics = NSGraphicsContext(bitmapImageRep: bitmap) else { fatalError("Cannot initialize icon canvas") }
let context = graphics.cgContext
context.clear(CGRect(x: 0, y: 0, width: size, height: size))
context.setAllowsAntialiasing(true)
context.setShouldAntialias(true)
context.translateBy(x: 0, y: CGFloat(size))
context.scaleBy(x: 1, y: -1)
func color(_ red: Int, _ green: Int, _ blue: Int, _ alpha: CGFloat = 1) -> CGColor {
    CGColor(red: CGFloat(red) / 255, green: CGFloat(green) / 255, blue: CGFloat(blue) / 255, alpha: alpha)
}
let shape = CGPath(roundedRect: CGRect(x: 64, y: 64, width: 896, height: 896), cornerWidth: 196, cornerHeight: 196, transform: nil)
context.saveGState()
context.addPath(shape)
context.clip()
let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: [color(51, 52, 83), color(21, 22, 32)] as CFArray, locations: [0, 1])!
context.drawLinearGradient(gradient, start: CGPoint(x: 64, y: 64), end: CGPoint(x: 960, y: 960), options: [.drawsBeforeStartLocation, .drawsAfterEndLocation])
context.restoreGState()
context.setStrokeColor(color(133, 133, 242, 0.52))
context.setLineWidth(6)
context.addPath(CGPath(roundedRect: CGRect(x: 67, y: 67, width: 890, height: 890), cornerWidth: 193, cornerHeight: 193, transform: nil))
context.strokePath()
context.setStrokeColor(color(244, 244, 255))
context.setLineWidth(62)
context.setLineCap(.round)
context.setLineJoin(.round)
context.move(to: CGPoint(x: 298, y: 386))
context.addLine(to: CGPoint(x: 438, y: 512))
context.addLine(to: CGPoint(x: 298, y: 638))
context.move(to: CGPoint(x: 516, y: 638))
context.addLine(to: CGPoint(x: 730, y: 638))
context.strokePath()
guard let data = bitmap.representation(using: .png, properties: [:]) else { fatalError("Cannot encode icon PNG") }
try data.write(to: URL(fileURLWithPath: CommandLine.arguments[1]))
`

try {
  mkdirSync(output, { recursive: true })
  writeFileSync(join(output, 'icon.svg'), svg)
  if (!process.argv.includes('--from-png')) {
    const source = join(temporary, 'icon.swift')
    writeFileSync(source, swift)
    execFileSync('swift', [source, join(output, 'icon.png')], {
      stdio: 'inherit',
      env: { ...process.env, CLANG_MODULE_CACHE_PATH: join(temporary, 'clang-cache'), SWIFT_MODULE_CACHE_PATH: join(temporary, 'swift-cache') }
    })
  }
  const png = readFileSync(join(output, 'icon.png'))
  if (png.readUInt32BE(16) !== 1024 || png.readUInt32BE(20) !== 1024) throw new Error('Source PNG must be 1024×1024')
  const resize = (size, destination) => execFileSync('sips', ['-z', String(size), String(size), join(output, 'icon.png'), '--out', destination], { stdio: 'ignore' })
  const images = new Map([[1024, png]])
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512]) {
    const file = join(temporary, `${size}.png`)
    resize(size, file)
    const data = readFileSync(file)
    if (data.readUInt32BE(16) !== size || data.readUInt32BE(20) !== size) throw new Error('Generated icon has incorrect dimensions')
    images.set(size, data)
  }
  // Modern ICNS stores PNG representations in tagged, big-endian chunks.
  const representations = [['icp4', 16], ['icp5', 32], ['icp6', 64], ['ic07', 128], ['ic08', 256], ['ic09', 512], ['ic10', 1024], ['ic11', 32], ['ic12', 64], ['ic13', 256], ['ic14', 512]]
  const chunks = representations.map(([type, size]) => {
    const data = images.get(size)
    const header = Buffer.alloc(8)
    header.write(type, 0, 4, 'ascii')
    header.writeUInt32BE(8 + data.length, 4)
    return Buffer.concat([header, data])
  })
  const icnsHeader = Buffer.alloc(8)
  icnsHeader.write('icns', 0, 4, 'ascii')
  icnsHeader.writeUInt32BE(8 + chunks.reduce((sum, chunk) => sum + chunk.length, 0), 4)
  writeFileSync(join(output, 'icon.icns'), Buffer.concat([icnsHeader, ...chunks]))

  // PNG-compressed ICO entries are supported by Windows Vista and newer.
  const sizes = [16, 24, 32, 48, 64, 128, 256]
  const entries = sizes.map(size => images.get(size))
  const header = Buffer.alloc(6 + sizes.length * 16)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(sizes.length, 4)
  let offset = header.length
  entries.forEach((data, index) => {
    const record = 6 + index * 16
    header[record] = sizes[index] === 256 ? 0 : sizes[index]
    header[record + 1] = header[record]
    header.writeUInt16LE(1, record + 4)
    header.writeUInt16LE(32, record + 6)
    header.writeUInt32LE(data.length, record + 8)
    header.writeUInt32LE(offset, record + 12)
    offset += data.length
  })
  writeFileSync(join(output, 'icon.ico'), Buffer.concat([header, ...entries]))
  console.log('Generated build/icon.svg, icon.png (1024×1024), icon.icns and icon.ico (16–256px).')
} finally {
  rmSync(temporary, { recursive: true, force: true })
}
