import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import type { Page } from '@playwright/test'
import type { AxeResults, RunOptions } from 'axe-core'

const AXE = readFileSync(createRequire(import.meta.url).resolve('axe-core/axe.min.js'), 'utf8')

/**
 * Collects what went wrong in a page since the last call: uncaught errors, errors in the console, and requests that
 * failed. `expected` names answers that belong to a screen, such as the 404 of "page not found".
 */
export function watchProblems(page: Page): (expected?: RegExp) => string[] {
  let problems: string[] = []
  page.on('pageerror', (error) => problems.push(`uncaught: ${error.message}`))
  page.on('console', (message) => {
    // The browser writes one of these for every answer with an error status; those are counted below, with their address.
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource'))
      problems.push(`console: ${message.text().slice(0, 300)}`)
  })
  page.on('response', (response) => {
    if (response.status() >= 400) problems.push(`${response.status()} ${new URL(response.url()).pathname}`)
  })
  page.on('requestfailed', (request) => {
    // Leaving a screen ends its requests.
    const reason = request.failure()?.errorText ?? ''
    if (reason !== 'net::ERR_ABORTED') problems.push(`${reason} ${new URL(request.url()).pathname}`)
  })
  return (expected) => {
    const found = problems.filter((problem) => !expected?.test(problem))
    problems = []
    return found
  }
}

/** Barriers of level serious or critical, one line for each rule, with the first places it was found in. */
export async function barriers(page: Page): Promise<string[]> {
  if (!(await page.evaluate(() => 'axe' in window))) await page.evaluate(AXE)
  const options: RunOptions = { resultTypes: ['violations'] }
  const violations = await page.evaluate(async (o) => {
    const { axe } = window as unknown as { axe: { run(root: Document, o: RunOptions): Promise<AxeResults> } }
    return (await axe.run(document, o)).violations
  }, options)
  return violations
    .filter((v) => v.impact === 'serious' || v.impact === 'critical')
    .map((v) => {
      const places = v.nodes
        .slice(0, 3)
        .map((n) => `${n.html.slice(0, 160)} (${n.any[0]?.message ?? n.all[0]?.message ?? ''})`)
      return `${v.id}, ${v.nodes.length} times: ${places.join(' | ')}`
    })
}

/** How many pixels the page can be pushed sideways. Wide content has to scroll inside its own frame. */
export function sideways(page: Page): Promise<number> {
  return page.evaluate(() => {
    const main = document.querySelector('.tp-main')
    return Math.max(
      document.documentElement.scrollWidth - window.innerWidth,
      main ? main.scrollWidth - main.clientWidth : 0,
    )
  })
}
