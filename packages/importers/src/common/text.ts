import type { ImportTarget } from './target.ts'

/**
 * Characters that PostgreSQL refuses: NUL in `text` and `jsonb`, and halves of surrogate pairs, which `jsonb` refuses as
 * escapes. Sources allow both (pasted binary text, cut emoji), so everything an importer writes is cleaned here, in one
 * place, on its way to the target.
 */
// biome-ignore lint/suspicious/noControlCharactersInRegex: NUL is exactly what has to go.
const NUL = /\u0000/g
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

// biome-ignore lint/suspicious/noControlCharactersInRegex: a quick test for NUL and surrogates before the real work.
const SUSPECT = /[\u0000\uD800-\uDFFF]/

export function cleanText(text: string): string {
  if (!SUSPECT.test(text)) return text
  return text.replace(NUL, '').replace(LONE_SURROGATE, '\uFFFD')
}

/** Cleans every string in plain objects and arrays. File contents and other binary values stay as they are. */
export function cleanDeep<T>(value: T): T {
  if (typeof value === 'string') return cleanText(value) as T
  if (Array.isArray(value)) {
    let changed = false
    const out = value.map((item) => {
      const next = cleanDeep(item)
      if (next !== item) changed = true
      return next
    })
    return (changed ? out : value) as T
  }
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    let changed = false
    const out: Record<string, unknown> = {}
    for (const [key, inner] of Object.entries(value)) {
      const next = cleanDeep(inner)
      const name = cleanText(key)
      if (next !== inner || name !== key) changed = true
      out[name] = next
    }
    return (changed ? out : value) as T
  }
  return value
}

/** True if a string anywhere in the value has a character PostgreSQL refuses. For checks in tests and targets. */
export function hasRefusedCharacters(value: unknown): boolean {
  return cleanDeep(value) !== value
}

/** The target with every argument of every call cleaned. Unchanged arguments are passed on without copying. */
export function cleaningTarget(target: ImportTarget): ImportTarget {
  return new Proxy(target, {
    get(object, key, receiver) {
      const member: unknown = Reflect.get(object, key, receiver)
      if (typeof member !== 'function') return member
      return (...args: unknown[]) => member.apply(object, args.map(cleanDeep))
    },
  })
}
