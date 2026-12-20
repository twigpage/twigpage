import { createHash, randomBytes } from 'node:crypto'

/** UUID version 7: sorted by time, which keeps indexes compact. */
export function newId(now = Date.now()): string {
  const b = randomBytes(16)
  b.writeUIntBE(now, 0, 6)
  b[6] = (b[6]! & 0x0f) | 0x70
  b[8] = (b[8]! & 0x3f) | 0x80
  const h = b.toString('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

const COUNTER = 4096

/**
 * Ids in ascending order, for things that are created together: rows without another sorting are listed by id. Two ids
 * of `newId` from the same millisecond come in any order. Here the first random bits after the time count upwards.
 */
export function newIds(count: number, now = Date.now()): string[] {
  return Array.from({ length: count }, (_, i) => {
    const id = newId(now + Math.floor(i / COUNTER))
    return `${id.slice(0, 15)}${(i % COUNTER).toString(16).padStart(3, '0')}${id.slice(18)}`
  })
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
