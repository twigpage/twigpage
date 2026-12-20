/**
 * Recognises file types from their content. The type the browser sends is never trusted: a page served from our origin
 * must not be able to run scripts, so HTML or SVG disguised as an image has to be recognised as what it is.
 */

/** Bytes needed by `detectType`. */
export const SNIFF_BYTES = 8192

const ascii = (head: Buffer, start: number, end: number) => head.toString('latin1', start, end)
const startsWith = (head: Buffer, bytes: readonly number[], offset = 0) =>
  head.length >= offset + bytes.length && bytes.every((byte, i) => head[offset + i] === byte)

/** Types that only need the first bytes. */
function binaryType(head: Buffer): string | null {
  if (startsWith(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png'
  if (startsWith(head, [0xff, 0xd8, 0xff])) return 'image/jpeg'
  if (ascii(head, 0, 6) === 'GIF87a' || ascii(head, 0, 6) === 'GIF89a') return 'image/gif'
  if (ascii(head, 0, 4) === 'RIFF') {
    const form = ascii(head, 8, 12)
    if (form === 'WEBP') return 'image/webp'
    if (form === 'WAVE') return 'audio/wav'
    if (form === 'AVI ') return 'video/x-msvideo'
  }
  if (ascii(head, 4, 8) === 'ftyp') return isoType(head)
  if (ascii(head, 0, 5) === '%PDF-') return 'application/pdf'
  if (startsWith(head, [0x1a, 0x45, 0xdf, 0xa3]))
    return head.subarray(0, 64).includes('webm') ? 'video/webm' : 'video/x-matroska'
  if (ascii(head, 0, 4) === 'OggS') return head.subarray(0, 256).includes('theora') ? 'video/ogg' : 'audio/ogg'
  if (ascii(head, 0, 4) === 'fLaC') return 'audio/flac'
  if (ascii(head, 0, 3) === 'ID3') return 'audio/mpeg'
  if (head.length >= 2 && head[0] === 0xff && (head[1]! & 0xf6) === 0xf0) return 'audio/aac'
  if (head.length >= 2 && head[0] === 0xff && (head[1]! & 0xe0) === 0xe0) return 'audio/mpeg'
  if (ascii(head, 0, 2) === 'BM' && head.length >= 26 && head.readUInt32LE(2) > 26) return 'image/bmp'
  if (startsWith(head, [0x00, 0x00, 0x01, 0x00]) && head.length >= 6 && head.readUInt16LE(4) > 0) return 'image/x-icon'
  if (startsWith(head, [0x49, 0x49, 0x2a, 0x00]) || startsWith(head, [0x4d, 0x4d, 0x00, 0x2a])) return 'image/tiff'
  if (startsWith(head, [0x50, 0x4b, 0x03, 0x04]) || startsWith(head, [0x50, 0x4b, 0x05, 0x06])) return 'application/zip'
  if (startsWith(head, [0x1f, 0x8b])) return 'application/gzip'
  if (startsWith(head, [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c])) return 'application/x-7z-compressed'
  if (ascii(head, 0, 4) === 'Rar!') return 'application/vnd.rar'
  if (startsWith(head, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) return 'application/x-ole-storage'
  return null
}

/** ISO base media files: the brands in the `ftyp` box tell images, audio and video apart. */
function isoType(head: Buffer): string {
  const size = Math.min(head.length, Math.max(16, head.readUInt32BE(0)))
  const brands: string[] = []
  for (let i = 8; i + 4 <= size; i += 4) if (i !== 12) brands.push(ascii(head, i, i + 4))
  if (brands.includes('avif') || brands.includes('avis')) return 'image/avif'
  if (brands.some((b) => ['heic', 'heix', 'heim', 'heis', 'mif1', 'msf1'].includes(b))) return 'image/heic'
  if (brands[0] === 'M4A ' || brands[0] === 'M4B ') return 'audio/mp4'
  if (brands[0] === 'qt  ') return 'video/quicktime'
  return 'video/mp4'
}

/** Decodes the start of a file as UTF-8, or returns null for binary content. A character cut off at the end is fine. */
function asText(head: Buffer, complete: boolean): string | null {
  let bytes = head
  if (startsWith(bytes, [0xef, 0xbb, 0xbf])) bytes = bytes.subarray(3)
  if (bytes.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: !complete })
  } catch {
    return null
  }
}

const MARKUP = /<(script|html|head|body|iframe|frame|object|embed|svg|meta|link|style|form|img|a|base|math|xml)\b/i
const BROWSER_HTML_START =
  /^<(!doctype\s+html|html|head|body|script|iframe|h1|div|font|table|a|style|title|b|br|p|!--|\?xml)[\s>/]/i

/** Removes the XML declaration, comments, processing instructions and the doctype before the root element. */
function rootElement(text: string): string | null {
  let rest = text.trimStart()
  for (;;) {
    const skip = /^(<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!doctype[^>[]*(\[[\s\S]*?\])?\s*>)\s*/i.exec(rest)
    if (!skip) break
    rest = rest.slice(skip[0].length)
  }
  return /^<([A-Za-z][\w:.-]*)/.exec(rest)?.[1] ?? null
}

function textType(text: string, extension: string): string {
  const root = rootElement(text)
  if (root && (root.toLowerCase() === 'svg' || root.toLowerCase().endsWith(':svg'))) return 'image/svg+xml'
  // Anything a browser could take for HTML is served as HTML, which means only as a download.
  if (BROWSER_HTML_START.test(text.trimStart()) || MARKUP.test(text)) {
    return /^\s*<\?xml/i.test(text) && !/<\s*(html|script)\b/i.test(text) ? 'application/xml' : 'text/html'
  }
  return TEXT_EXTENSIONS[extension] ?? 'text/plain'
}

/** Plain text formats that keep their own type, so that they open in the right program. All are downloads. */
const TEXT_EXTENSIONS: Record<string, string> = {
  csv: 'text/csv',
  tsv: 'text/tab-separated-values',
  md: 'text/markdown',
  markdown: 'text/markdown',
  json: 'application/json',
  ics: 'text/calendar',
  vcf: 'text/vcard',
}

/** ZIP containers whose type follows from the extension. They are downloads either way. */
const ZIP_EXTENSIONS: Record<string, string> = {
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  odt: 'application/vnd.oasis.opendocument.text',
  ods: 'application/vnd.oasis.opendocument.spreadsheet',
  odp: 'application/vnd.oasis.opendocument.presentation',
  epub: 'application/epub+zip',
}
const OLE_EXTENSIONS: Record<string, string> = {
  doc: 'application/msword',
  xls: 'application/vnd.ms-excel',
  ppt: 'application/vnd.ms-powerpoint',
  msg: 'application/vnd.ms-outlook',
}

/**
 * The type of a file from its first bytes (`SNIFF_BYTES`). `complete` says whether `head` is the whole file. The name
 * only refines types that the content leaves open, and never leads to a type that is shown inline.
 */
export function detectType(head: Buffer, name: string, complete: boolean): string {
  const extension = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase() ?? ''
  const binary = binaryType(head)
  if (binary === 'application/zip') return ZIP_EXTENSIONS[extension] ?? binary
  if (binary === 'application/x-ole-storage') return OLE_EXTENSIONS[extension] ?? 'application/octet-stream'
  if (binary) return binary
  if (head.length === 0) return 'application/octet-stream'
  const text = asText(head, complete)
  return text === null ? 'application/octet-stream' : textType(text, extension)
}

/** Types that are harmless when the browser shows them itself. Everything else is offered as a download only. */
export const INLINE_TYPES: ReadonlySet<string> = new Set([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/x-icon',
  'video/mp4',
  'video/webm',
  'video/ogg',
  'video/quicktime',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/flac',
  'audio/aac',
  'audio/mp4',
  'application/pdf',
  'text/plain',
])

export interface Dimensions {
  width: number
  height: number
}

/** Width and height of an image from its start (up to `DIMENSION_BYTES`), or null. */
export function imageSize(head: Buffer, mime: string): Dimensions | null {
  try {
    const size = SIZE_READERS[mime]?.(head) ?? null
    return size && size.width > 0 && size.height > 0 && size.width < 1e6 && size.height < 1e6 ? size : null
  } catch {
    // A damaged or cut-off header: the file stays usable, only without dimensions.
    return null
  }
}

/** JPEG files may carry large metadata before the size, so more than the sniffing bytes is kept. */
export const DIMENSION_BYTES = 1024 * 1024

const SIZE_READERS: Record<string, (head: Buffer) => Dimensions | null> = {
  'image/png': (b) => (ascii(b, 12, 16) === 'IHDR' ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) } : null),
  'image/gif': (b) => ({ width: b.readUInt16LE(6), height: b.readUInt16LE(8) }),
  'image/bmp': (b) => ({ width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)) }),
  'image/webp': webpSize,
  'image/jpeg': jpegSize,
  'image/avif': avifSize,
  'image/svg+xml': svgSize,
}

function webpSize(b: Buffer): Dimensions | null {
  const chunk = ascii(b, 12, 16)
  if (chunk === 'VP8 ') return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
  if (chunk === 'VP8L') {
    const [b0, b1, b2, b3] = [b[21]!, b[22]!, b[23]!, b[24]!]
    return { width: 1 + (((b1 & 0x3f) << 8) | b0), height: 1 + (((b3 & 0xf) << 10) | (b2 << 2) | ((b1 & 0xc0) >> 6)) }
  }
  if (chunk === 'VP8X') return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) }
  return null
}

const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

function jpegSize(b: Buffer): Dimensions | null {
  let orientation = 1
  let i = 2
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) return null
    const marker = b[i + 1]!
    if (marker === 0xff) {
      i += 1
      continue
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2
      continue
    }
    const length = b.readUInt16BE(i + 2)
    if (marker === 0xe1 && ascii(b, i + 4, i + 10) === 'Exif\0\0')
      orientation = exifOrientation(b, i + 10) ?? orientation
    if (SOF.has(marker)) {
      const height = b.readUInt16BE(i + 5)
      const width = b.readUInt16BE(i + 7)
      // Browsers turn images by their EXIF orientation, so the displayed size is what matters for the layout.
      return orientation >= 5 && orientation <= 8 ? { width: height, height: width } : { width, height }
    }
    i += 2 + length
  }
  return null
}

function exifOrientation(b: Buffer, tiff: number): number | null {
  const little = ascii(b, tiff, tiff + 2) === 'II'
  const u16 = (at: number) => (little ? b.readUInt16LE(at) : b.readUInt16BE(at))
  const u32 = (at: number) => (little ? b.readUInt32LE(at) : b.readUInt32BE(at))
  const ifd = tiff + u32(tiff + 4)
  const count = u16(ifd)
  for (let n = 0; n < count; n++) {
    const entry = ifd + 2 + n * 12
    if (u16(entry) === 0x0112) return u16(entry + 8)
  }
  return null
}

/** Walks the boxes `meta` → `iprp` → `ipco` and takes the largest `ispe` (grids also list their tiles). */
function avifSize(b: Buffer): Dimensions | null {
  let best: Dimensions | null = null
  let rotated = false
  const walk = (start: number, end: number) => {
    let i = start
    while (i + 8 <= end) {
      let size = b.readUInt32BE(i)
      const type = ascii(b, i + 4, i + 8)
      let header = 8
      if (size === 1) {
        size = Number(b.readBigUInt64BE(i + 8))
        header = 16
      } else if (size === 0) size = end - i
      if (size < header) return
      const boxEnd = Math.min(end, i + size)
      if (type === 'meta') walk(i + header + 4, boxEnd)
      else if (type === 'iprp' || type === 'ipco') walk(i + header, boxEnd)
      else if (type === 'ispe' && i + header + 12 <= b.length) {
        const width = b.readUInt32BE(i + header + 4)
        const height = b.readUInt32BE(i + header + 8)
        if (!best || width * height > best.width * best.height) best = { width, height }
      } else if (type === 'irot' && i + header < b.length) rotated = (b[i + header]! & 0x3) % 2 === 1
      i += size
    }
  }
  walk(0, b.length)
  const found = best as Dimensions | null
  return found && rotated ? { width: found.height, height: found.width } : found
}

/** Size from `width`/`height` in pixels, otherwise from the `viewBox`. Relative sizes say nothing. */
function svgSize(b: Buffer): Dimensions | null {
  const text = b.toString('utf8')
  const tag = /<(?:[\w.-]+:)?svg\b([^>]*)>/i.exec(text)?.[1]
  if (!tag) return null
  const attribute = (name: string) => new RegExp(`\\s${name}\\s*=\\s*(["'])([^"']*)\\1`, 'i').exec(tag)?.[2]?.trim()
  const pixels = (value: string | undefined) => {
    const match = value ? /^([0-9]*\.?[0-9]+)(px)?$/i.exec(value) : null
    return match ? Math.round(Number(match[1])) : null
  }
  const viewBox = attribute('viewBox')
    ?.split(/[\s,]+/)
    .map(Number)
    .filter((n) => Number.isFinite(n))
  const box = viewBox?.length === 4 ? { width: viewBox[2]!, height: viewBox[3]! } : null
  let width = pixels(attribute('width'))
  let height = pixels(attribute('height'))
  if (box && box.width > 0 && box.height > 0) {
    if (width && !height) height = Math.round((width * box.height) / box.width)
    if (height && !width) width = Math.round((height * box.width) / box.height)
    width ??= Math.round(box.width)
    height ??= Math.round(box.height)
  }
  return width && height ? { width, height } : null
}
