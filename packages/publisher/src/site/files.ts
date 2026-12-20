import { createHash } from 'node:crypto'
import { slugify } from '../render/blocks.ts'
import type { FileInfo } from '../types.ts'

export const sha256 = (data: Uint8Array | string): string => createHash('sha256').update(data).digest('hex')

/**
 * Extensions a web server delivers as passive content. Everything else is published with `.bin`, which servers send
 * as `application/octet-stream`: a visitor downloads it instead of the browser running it on the site's origin.
 */
const SAFE_TYPES: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/avif': 'avif',
  'image/svg+xml': 'svg',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'video/mp4': 'mp4',
  'video/webm': 'webm',
  'video/ogg': 'ogv',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/mp4': 'm4a',
  'audio/webm': 'weba',
  'application/pdf': 'pdf',
  'application/zip': 'zip',
  'text/plain': 'txt',
  'text/csv': 'csv',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
  'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx',
  'application/vnd.oasis.opendocument.text': 'odt',
  'application/vnd.oasis.opendocument.spreadsheet': 'ods',
  'application/vnd.oasis.opendocument.presentation': 'odp',
}

/**
 * SVG is an image format that can carry script. Such files would run on the site's origin when opened directly, so
 * only plain drawings are published as SVG.
 */
export function isPassiveSvg(content: Uint8Array): boolean {
  const text = new TextDecoder().decode(content).toLowerCase()
  return !/<script|<foreignobject|<iframe|<embed|<object|\son[a-z]+\s*=|javascript:|<!entity|xlink:href\s*=\s*["']?(?!#)|href\s*=\s*["']?(?!#|data:image\/)/.test(
    text,
  )
}

/** Whether the content must be read to name the file: SVG is checked for script. */
export const needsContentForPath = (info: FileInfo) => (SAFE_TYPES[info.mimeType.toLowerCase()] ?? 'bin') === 'svg'

/** `content` may be null unless `needsContentForPath`; `hash` is the sha256 of the content. */
export function mediaPath(
  fileId: string,
  info: FileInfo,
  content: Uint8Array | null,
  hash: string,
): { path: string; mimeType: string } {
  let extension = SAFE_TYPES[info.mimeType.toLowerCase()] ?? 'bin'
  let mimeType = extension === 'bin' ? 'application/octet-stream' : info.mimeType.toLowerCase()
  if (extension === 'svg' && (!content || !isPassiveSvg(content))) {
    extension = 'bin'
    mimeType = 'application/octet-stream'
  }
  const base = slugify(info.name.replace(/\.[^.]*$/, '')) || `file-${fileId.replace(/-/g, '').slice(0, 8)}`
  return { path: `media/${base.slice(0, 60)}.${hash.slice(0, 12)}.${extension}`, mimeType }
}

/** Pixel size from the file header, for images whose size the caller did not know. */
export function imageSize(content: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(content.buffer, content.byteOffset, content.byteLength)
  const at = (offset: number, length: number) =>
    content.length >= offset + length ? String.fromCharCode(...content.subarray(offset, offset + length)) : ''
  try {
    if (at(1, 3) === 'PNG' && at(12, 4) === 'IHDR') return { width: view.getUint32(16), height: view.getUint32(20) }
    if (at(0, 3) === 'GIF') return { width: view.getUint16(6, true), height: view.getUint16(8, true) }
    if (at(0, 4) === 'RIFF' && at(8, 4) === 'WEBP') return webpSize(view, at(12, 4))
    if (content[0] === 0xff && content[1] === 0xd8) return jpegSize(view)
    if (/<svg[\s>]/i.test(at(0, Math.min(content.length, 2048)))) return svgSize(new TextDecoder().decode(content))
  } catch {
    // A truncated header: the image is shown without a size.
  }
  return null
}

function webpSize(view: DataView, chunk: string): { width: number; height: number } | null {
  if (chunk === 'VP8X')
    return { width: 1 + (view.getUint32(24, true) & 0xffffff), height: 1 + (view.getUint32(27, true) & 0xffffff) }
  if (chunk === 'VP8 ') return { width: view.getUint16(26, true) & 0x3fff, height: view.getUint16(28, true) & 0x3fff }
  if (chunk === 'VP8L') {
    const bits = view.getUint32(21, true)
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
  }
  return null
}

function jpegSize(view: DataView): { width: number; height: number } | null {
  let offset = 2
  while (offset + 9 < view.byteLength) {
    if (view.getUint8(offset) !== 0xff) return null
    const marker = view.getUint8(offset + 1)
    const length = view.getUint16(offset + 2)
    // Start-of-frame markers carry the size; 0xc4, 0xc8 and 0xcc are other tables.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc)
      return { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) }
    offset += 2 + length
  }
  return null
}

function svgSize(text: string): { width: number; height: number } | null {
  const tag = /<svg\b[^>]*>/i.exec(text)?.[0] ?? ''
  const number = (name: string) => {
    const value = new RegExp(`\\s${name}\\s*=\\s*["']\\s*([\\d.]+)(px)?\\s*["']`, 'i').exec(tag)?.[1]
    return value ? Math.round(Number(value)) : null
  }
  const width = number('width')
  const height = number('height')
  if (width && height) return { width, height }
  const box = /\sviewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag)
  return box ? { width: Math.round(Number(box[1])), height: Math.round(Number(box[2])) } : null
}
