import { command } from './commands.ts'
import type { Monitor } from './monitor.ts'

export interface MemorySample {
  at: number
  bytes: number
}

/** Asks for the memory of the app every few seconds. The command prints a number of bytes. */
export function watchMemory(monitor: Monitor, line: string | null, everyMs: number) {
  const samples: MemorySample[] = []
  if (!line) return { samples, stop: async () => {} }
  let stopped = false
  let wake = () => {}
  const loop = (async () => {
    while (!stopped) {
      const bytes = await command(line, undefined, 20_000).then(Number, () => Number.NaN)
      if (bytes > 0) samples.push({ at: Date.now(), bytes })
      // Without an answer the app is down or restarting; there is nothing to measure then.
      else monitor.count('memory not measured')
      await new Promise<void>((resolve) => {
        wake = resolve
        setTimeout(resolve, everyMs)
      })
    }
  })()
  return {
    samples,
    stop: async () => {
      stopped = true
      wake()
      await loop
    },
  }
}
