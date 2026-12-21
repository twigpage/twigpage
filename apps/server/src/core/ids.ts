import { createHash, randomBytes } from 'node:crypto'

const COUNTER = 4096
let lastTime = 0
let lastCount = 0

/**
 * UUID version 7: sorted by time, which keeps indexes compact. The ids of one process ascend, also within a millisecond:
 * the 12 bits after the time count upwards from a random start (RFC 9562, 6.2, method 1), the other 62 bits are random.
 * Rows without another sorting are listed by id, so what one request writes is listed in the order it was written.
 */
export function newId(): string {
  const b = randomBytes(16)
  const start = ((b[6]! & 0x07) << 8) | b[7]!
  const now = Date.now()
  if (now > lastTime) {
    lastTime = now
    lastCount = start
  } else if (++lastCount === COUNTER) {
    // More ids in one millisecond than the counter holds: go on in the next one. The clock catches up.
    lastTime += 1
    lastCount = start
  }
  b.writeUIntBE(lastTime, 0, 6)
  b[6] = 0x70 | (lastCount >> 8)
  b[7] = lastCount & 0xff
  b[8] = (b[8]! & 0x3f) | 0x80
  const h = b.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

/** Ids in ascending order, for things that are created together. */
export function newIds(count: number): string[] {
  return Array.from({ length: count }, () => newId())
}

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
/** Whether PostgreSQL takes the text as an id. Ids inside documents and comments come from clients unchecked. */
export const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID.test(value)

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789'
/** Short id for properties and options. 252 is the largest multiple of 36 below 256, so every letter is equally likely. */
export function shortId(length = 8): string {
  let out = ''
  while (out.length < length)
    for (const byte of randomBytes(length * 2)) if (byte < 252 && out.length < length) out += ALPHABET[byte % 36]
  return out
}

export const sha256 = (data: string | Uint8Array): string => createHash('sha256').update(data).digest('hex')
export const randomToken = (bytes = 32): string => randomBytes(bytes).toString('base64url')
