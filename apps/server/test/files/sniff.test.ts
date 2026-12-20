import { describe, expect, it } from 'vitest'
import { cleanName, contentDisposition, idsIn } from '../../src/files/names.ts'
import { detectType, imageSize } from '../../src/files/sniff.ts'
import { png } from './support.ts'

const detect = (content: string | Buffer, name = 'file') =>
  detectType(typeof content === 'string' ? Buffer.from(content) : content, name, true)

function jpeg(width: number, height: number, orientation?: number): Buffer {
  const parts: Buffer[] = [Buffer.from([0xff, 0xd8])]
  if (orientation) {
    // APP1 with a minimal big-endian TIFF header and one IFD entry for the orientation.
    const tiff = Buffer.alloc(8 + 2 + 12 + 4)
    tiff.write('MM', 0, 'latin1')
    tiff.writeUInt16BE(42, 2)
    tiff.writeUInt32BE(8, 4)
    tiff.writeUInt16BE(1, 8)
    tiff.writeUInt16BE(0x0112, 10)
    tiff.writeUInt16BE(3, 12)
    tiff.writeUInt32BE(1, 14)
    tiff.writeUInt16BE(orientation, 18)
    const payload = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff])
    const header = Buffer.from([0xff, 0xe1, 0, 0])
    header.writeUInt16BE(payload.length + 2, 2)
    parts.push(header, payload)
  }
  // A large comment segment before the frame, as cameras write.
  const comment = Buffer.alloc(30_000, 0x20)
  const com = Buffer.from([0xff, 0xfe, 0, 0])
  com.writeUInt16BE(comment.length + 2, 2)
  parts.push(com, comment)
  const sof = Buffer.from([0xff, 0xc2, 0, 11, 8, 0, 0, 0, 0, 1, 1, 0x11, 0])
  sof.writeUInt16BE(height, 5)
  sof.writeUInt16BE(width, 7)
  parts.push(sof)
  return Buffer.concat(parts)
}

function box(type: string, ...content: Buffer[]): Buffer {
  const body = Buffer.concat(content)
  const head = Buffer.alloc(8)
  head.writeUInt32BE(body.length + 8, 0)
  head.write(type, 4, 'latin1')
  return Buffer.concat([head, body])
}
function avif(width: number, height: number): Buffer {
  const ispe = (w: number, h: number) => {
    const b = Buffer.alloc(12)
    b.writeUInt32BE(w, 4)
    b.writeUInt32BE(h, 8)
    return box('ispe', b)
  }
  const ftyp = box('ftyp', Buffer.from('avif\0\0\0\0avifmif1miaf', 'latin1'))
  const meta = box(
    'meta',
    Buffer.alloc(4),
    box('hdlr', Buffer.alloc(20)),
    box('iprp', box('ipco', ispe(64, 64), ispe(width, height))),
  )
  return Buffer.concat([ftyp, meta])
}

describe('type detection', () => {
  it('recognises formats by content, not by name', () => {
    expect(detect(png(1, 1), 'a.txt')).toBe('image/png')
    expect(detect(jpeg(1, 1), 'a.html')).toBe('image/jpeg')
    expect(detect('GIF87a....', 'a.svg')).toBe('image/gif')
    expect(detect(Buffer.concat([Buffer.from('RIFF\0\0\0\0WEBPVP8X'), Buffer.alloc(20)]))).toBe('image/webp')
    expect(detect(avif(10, 10))).toBe('image/avif')
    expect(detect('%PDF-1.7\n')).toBe('application/pdf')
    expect(detect(Buffer.concat([Buffer.from([0, 0, 0, 0x14]), Buffer.from('ftypqt  \0\0\0\0qt  ')]))).toBe(
      'video/quicktime',
    )
    expect(detect(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]))).toBe('video/webm')
    expect(detect('ID3\x04\0\0')).toBe('audio/mpeg')
    expect(detect('OggS\0\x02')).toBe('audio/ogg')
    expect(detect('PK\x03\x04rest', 'report.docx')).toBe(
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    )
    expect(detect('PK\x03\x04rest', 'report.html')).toBe('application/zip')
    expect(detect(Buffer.from([0, 1, 2, 3, 0, 0xff]))).toBe('application/octet-stream')
    expect(detect('')).toBe('application/octet-stream')
  })

  it('treats text that a browser could take for HTML as HTML', () => {
    expect(detect('<!doctype html><title>x</title>', 'a.png')).toBe('text/html')
    expect(detect('\n\n  <script>alert(1)</script>')).toBe('text/html')
    expect(detect('harmless text\n\n<iframe src=x>')).toBe('text/html')
    expect(detect('<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script/></html>')).toBe('text/html')
    expect(detect('<?xml version="1.0"?><data/>')).toBe('application/xml')
    expect(detect('just words, 1 < 2 and a > b')).toBe('text/plain')
    expect(detect('﻿a,b\n1,2', 'list.csv')).toBe('text/csv')
    expect(detect('Grüße aus Köln')).toBe('text/plain')
  })

  it('recognises SVG behind declarations, comments and a doctype', () => {
    const svg = `<?xml version="1.0"?>
<!-- made by hand -->
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 300 150"><script>alert(1)</script></svg>`
    expect(detect(svg, 'x.png')).toBe('image/svg+xml')
    expect(detect('<svg:svg xmlns:svg="http://www.w3.org/2000/svg"/>')).toBe('image/svg+xml')
    expect(imageSize(Buffer.from(svg), 'image/svg+xml')).toEqual({ width: 300, height: 150 })
    expect(imageSize(Buffer.from('<svg width="40px" viewBox="0 0 20 10">'), 'image/svg+xml')).toEqual({
      width: 40,
      height: 20,
    })
    expect(imageSize(Buffer.from('<svg width="100%" height="2em">'), 'image/svg+xml')).toBeNull()
  })
})

describe('image dimensions', () => {
  it('reads PNG, GIF, JPEG, WebP, AVIF and BMP headers', () => {
    expect(imageSize(png(1920, 1080), 'image/png')).toEqual({ width: 1920, height: 1080 })
    const gif = Buffer.from('GIF89a\x40\x01\xf0\x00', 'latin1')
    expect(imageSize(gif, 'image/gif')).toEqual({ width: 320, height: 240 })
    expect(imageSize(jpeg(4000, 3000), 'image/jpeg')).toEqual({ width: 4000, height: 3000 })
    // Turned by EXIF: the browser shows it upright.
    expect(imageSize(jpeg(4000, 3000, 6), 'image/jpeg')).toEqual({ width: 3000, height: 4000 })

    const vp8x = Buffer.alloc(30)
    vp8x.write('RIFF', 0, 'latin1')
    vp8x.write('WEBPVP8X', 8, 'latin1')
    vp8x.writeUIntLE(799, 24, 3)
    vp8x.writeUIntLE(599, 27, 3)
    expect(imageSize(vp8x, 'image/webp')).toEqual({ width: 800, height: 600 })
    const vp8l = Buffer.alloc(30)
    vp8l.write('RIFF', 0, 'latin1')
    vp8l.write('WEBPVP8L', 8, 'latin1')
    // 100 × 50: width-1 and height-1 packed into 14 bits each.
    const bits = 99 | (49 << 14)
    vp8l.writeUInt32LE(bits, 21)
    expect(imageSize(vp8l, 'image/webp')).toEqual({ width: 100, height: 50 })
    const vp8 = Buffer.alloc(30)
    vp8.write('RIFF', 0, 'latin1')
    vp8.write('WEBPVP8 ', 8, 'latin1')
    vp8.writeUInt16LE(640, 26)
    vp8.writeUInt16LE(360, 28)
    expect(imageSize(vp8, 'image/webp')).toEqual({ width: 640, height: 360 })

    expect(imageSize(avif(1200, 800), 'image/avif')).toEqual({ width: 1200, height: 800 })
    const bmp = Buffer.alloc(30)
    bmp.write('BM', 0, 'latin1')
    bmp.writeInt32LE(16, 18)
    bmp.writeInt32LE(-8, 22)
    expect(imageSize(bmp, 'image/bmp')).toEqual({ width: 16, height: 8 })
  })

  it('returns null for damaged or cut-off headers instead of failing', () => {
    expect(imageSize(Buffer.from([0x89, 0x50]), 'image/png')).toBeNull()
    expect(imageSize(jpeg(10, 10).subarray(0, 100), 'image/jpeg')).toBeNull()
    expect(imageSize(Buffer.from('RIFF'), 'image/webp')).toBeNull()
    expect(imageSize(avif(10, 10).subarray(0, 40), 'image/avif')).toBeNull()
    expect(imageSize(Buffer.from('anything'), 'application/pdf')).toBeNull()
  })
})

describe('names', () => {
  it('cleans names and builds headers that cannot be broken', () => {
    expect(cleanName('a/b\\c.txt')).toBe('c.txt')
    expect(cleanName('  line\r\nbreak\t.txt ')).toBe('linebreak.txt')
    expect(cleanName('')).toBe('file')
    expect(cleanName(`${'x'.repeat(300)}.pdf`)).toBe(`${'x'.repeat(196)}.pdf`)
    expect(contentDisposition('attachment', 'quote"back\\slash%.txt')).toBe(
      `attachment; filename="quote_back_slash_.txt"; filename*=UTF-8''quote%22back%5Cslash%25.txt`,
    )
    expect(contentDisposition('inline', "it's (1).txt")).toBe(
      `inline; filename="it's (1).txt"; filename*=UTF-8''it%27s%20%281%29.txt`,
    )
  })

  it('finds ids in any text', () => {
    const id = '0190a0a0-1234-7000-8000-00000000abcd'
    expect(idsIn(`{"url":"tp-file:${id}"} /api/v1/files/${id.toUpperCase()}/x`)).toEqual([id])
  })
})
