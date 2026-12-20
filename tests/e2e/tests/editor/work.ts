import type { CDPSession, Page } from '@playwright/test'

/**
 * What the browser does for one key press, counted instead of timed: the same on a fast and on an overloaded machine.
 */
export interface Work {
  /** Calls of JavaScript functions: our code, the editor, React. */
  calls: number
  /** Elements whose style was computed. */
  restyled: number
  /** Layouts forced or done. */
  layouts: number
  /** Changes of the page's elements, attributes and texts. */
  mutations: number
}

/** Longer than the pause after which the editor draws the next diagram outside the window. */
const REST_MS = 3000

/**
 * Waits until nothing on the page has changed for a while: colours of code and diagrams are ready then, and their work
 * is not counted for a key. Fails if the page never comes to rest.
 */
export async function waitForRest(page: Page): Promise<void> {
  const last = await page.evaluate(
    (rest) =>
      new Promise<string | null>((resolve) => {
        let change = ''
        const finish = (result: string | null) => {
          observer.disconnect()
          clearTimeout(timer)
          clearTimeout(limit)
          resolve(result)
        }
        const observer = new MutationObserver(([first]) => {
          change = `${first?.type} in ${(first?.target as Element | undefined)?.className}`
          clearTimeout(timer)
          timer = setTimeout(() => finish(null), rest)
        })
        let timer = setTimeout(() => finish(null), rest)
        const limit = setTimeout(() => finish(change), 45_000)
        observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
      }),
    REST_MS,
  )
  if (last !== null) throw new Error(`The page does not come to rest; last change: ${last}`)
}

/** Runs `action` `times` times and returns the work of one run, averaged. */
export async function countWork(page: Page, times: number, action: (run: number) => Promise<void>): Promise<Work> {
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('Profiler.enable')
    await cdp.send('Profiler.startPreciseCoverage', { callCount: true, detailed: false })
    await cdp.send('Performance.enable')
    const stopTrace = await traceStyles(cdp)
    await page.evaluate(() => {
      const state = { count: 0, stop: () => {} }
      const observer = new MutationObserver((records) => {
        state.count += records.length
      })
      observer.observe(document.body, { subtree: true, childList: true, attributes: true, characterData: true })
      state.stop = () => observer.disconnect()
      Object.assign(window, { __mutations: state })
    })
    // Taking the counts sets them back to zero.
    await cdp.send('Profiler.takePreciseCoverage')
    const before = await layouts(cdp)
    for (let run = 0; run < times; run++) await action(run)
    const { result } = await cdp.send('Profiler.takePreciseCoverage')
    const after = await layouts(cdp)
    const mutations = await page.evaluate(() => {
      const state = (window as unknown as { __mutations: { count: number; stop(): void } }).__mutations
      state.stop()
      return state.count
    })
    const restyled = await stopTrace()
    await cdp.send('Profiler.stopPreciseCoverage')
    let calls = 0
    for (const script of result) for (const { ranges } of script.functions) calls += ranges[0]?.count ?? 0
    const perRun = (total: number) => Math.round((total / times) * 10) / 10
    return {
      calls: perRun(calls),
      restyled: perRun(restyled),
      layouts: perRun(after - before),
      mutations: perRun(mutations),
    }
  } finally {
    await cdp.detach()
  }
}

async function layouts(cdp: CDPSession): Promise<number> {
  const { metrics } = await cdp.send('Performance.getMetrics')
  return metrics.find((metric) => metric.name === 'LayoutCount')?.value ?? 0
}

/** Sums up for how many elements the browser computes styles. */
async function traceStyles(cdp: CDPSession): Promise<() => Promise<number>> {
  let elements = 0
  cdp.on('Tracing.dataCollected', ({ value }) => {
    for (const event of value as unknown as { name?: string; args?: { elementCount?: number } }[])
      if (event.name === 'UpdateLayoutTree') elements += event.args?.elementCount ?? 0
  })
  await cdp.send('Tracing.start', {
    transferMode: 'ReportEvents',
    traceConfig: { includedCategories: ['devtools.timeline'] },
  })
  return async () => {
    const done = new Promise((resolve) => cdp.once('Tracing.tracingComplete', resolve))
    await cdp.send('Tracing.end')
    await done
    return elements
  }
}

/** Memory of a page after unused objects are gone. */
export interface Memory {
  megabytes: number
  nodes: number
  listeners: number
}

export async function measureMemory(page: Page): Promise<Memory> {
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('HeapProfiler.enable')
    // Some objects are freed only by a second run, after callbacks of the first.
    for (let i = 0; i < 3; i++) await cdp.send('HeapProfiler.collectGarbage')
    await cdp.send('Performance.enable')
    const { metrics } = await cdp.send('Performance.getMetrics')
    const value = (name: string) => metrics.find((metric) => metric.name === name)?.value ?? 0
    return {
      megabytes: Math.round(value('JSHeapUsedSize') / 1e5) / 10,
      nodes: value('Nodes'),
      listeners: value('JSEventListeners'),
    }
  } finally {
    await cdp.detach()
  }
}
