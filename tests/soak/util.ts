export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, Math.max(0, ms)))

/** Small seeded generator (mulberry32), one per actor, so that the choices of a run can be repeated with its seed. */
export class Random {
  #state: number
  constructor(seed: number, name: string) {
    let hash = seed >>> 0
    for (const char of name) hash = Math.imul(hash ^ char.charCodeAt(0), 0x01000193) >>> 0
    this.#state = hash
  }
  next(): number {
    this.#state = (this.#state + 0x6d2b79f5) >>> 0
    let t = this.#state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  int(below: number): number {
    return Math.floor(this.next() * below)
  }
  pick<T>(list: readonly T[]): T {
    if (list.length === 0) throw new Error('Nothing to pick from')
    return list[this.int(list.length)]!
  }
  /** Picks a key by its weight. */
  weighted<K extends string>(weights: Record<K, number>): K {
    const entries = Object.entries(weights) as [K, number][]
    let at = this.next() * entries.reduce((sum, [, weight]) => sum + weight, 0)
    for (const [key, weight] of entries) {
      at -= weight
      if (at < 0) return key
    }
    return entries.at(-1)![0]
  }
  /** Between half and one and a half times `ms`. */
  around(ms: number): number {
    return ms * (0.5 + this.next())
  }
}

/** Measured times in ms. */
export class Series {
  readonly values: number[] = []
  add(value: number): void {
    this.values.push(value)
  }
  summary() {
    const sorted = [...this.values].sort((a, b) => a - b)
    const at = (share: number) => {
      const value = sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))]
      return value === undefined ? null : Math.round(value * 10) / 10
    }
    return { count: sorted.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) }
  }
}

export const errorText = (error: unknown): string => {
  if (!(error instanceof Error)) return String(error)
  const cause =
    error.cause instanceof Error ? ` (${error.cause.message || (error.cause as { code?: string }).code})` : ''
  return `${error.message}${cause}`
}

export const countOf = (text: string, part: string): number => text.split(part).length - 1

/** Waits until `check` gives a value that is not null, undefined or false. */
export async function until<T>(
  check: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  ms: number,
  what: string,
  everyMs = 200,
): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const value = await check()
    if (value) return value
    if (Date.now() > end) throw new Error(`Waited ${ms} ms for ${what}`)
    await sleep(everyMs)
  }
}
