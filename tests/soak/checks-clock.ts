import type { CommentThread, Notification, PageVersion } from '@twigpage/schema/api'
import { Tab } from './browser.ts'
import { config } from './config.ts'
import { CLOCKS, PEOPLE, type PersonKey } from './people.ts'
import type { Results } from './results.ts'
import type { Actor, Run } from './rules.ts'
import { until } from './util.ts'

/**
 * Two people work on computers with a wrong clock. Times and order must come from the server: a comment written on a
 * computer two days ahead must not be on top for two days.
 */

/** The clocks of this machine and the server need not agree to the second; the wrong ones are off by an hour or more. */
const TOLERANCE_MS = 10_000

/** How far the clock of the server is ahead of the one of this machine. */
async function serverOffset(): Promise<number> {
  const from = Date.now()
  const response = await fetch(`${config.url}/readyz`)
  const to = Date.now()
  await response.text()
  const date = response.headers.get('date')
  if (!date) throw new Error('The server sends no Date header')
  return Date.parse(date) + 500 - (from + to) / 2
}

const time = (ms: number) => new Date(ms).toISOString()

function inOrder(what: string, stamps: string[], newestFirst: boolean, problems: string[]): void {
  for (let index = 1; index < stamps.length; index++) {
    const [before, after] = newestFirst ? [stamps[index]!, stamps[index - 1]!] : [stamps[index - 1]!, stamps[index]!]
    if (Date.parse(before) > Date.parse(after))
      problems.push(`${what}: ${stamps[index]} is listed after ${stamps[index - 1]}`)
  }
}

export async function checkClocks(run: Run, results: Results, people: Actor[]): Promise<void> {
  const { world, records, ledger, monitor } = run
  const problems: string[] = []
  const offset = await serverOffset()
  const within = (what: string, stamp: string, from: number, to: number) => {
    const at = Date.parse(stamp) - offset
    if (at < from - TOLERANCE_MS || at > to + TOLERANCE_MS)
      problems.push(`${what} has the time ${stamp}, but happened between ${time(from)} and ${time(to)}`)
  }
  const api = world.people.admin.api
  const wrong = (Object.keys(CLOCKS) as PersonKey[]).map((key) => world.people[key].id)
  let comments = 0
  let byWrongClocks = 0
  let versions = 0
  for (const [name, pageId] of Object.entries(world.pages)) {
    const threads = await api.ok<CommentThread[]>('GET', `/pages/${pageId}/threads`)
    inOrder(
      `threads of ${name}`,
      threads.map((thread) => thread.createdAt),
      false,
      problems,
    )
    for (const thread of threads) {
      inOrder(
        `comments of a thread on ${name}`,
        thread.comments.map((comment) => comment.createdAt),
        false,
        problems,
      )
      for (const comment of thread.comments) {
        const record = records.comments.find((entry) => comment.body?.includes(entry.mark))
        const mark = record && ledger.get(record.mark)
        if (!mark?.confirmedAt) continue
        comments++
        if (wrong.includes(record!.byUserId)) byWrongClocks++
        within(`comment ${mark.text} of ${mark.by}`, comment.createdAt, mark.at, mark.confirmedAt)
      }
    }
    const { items } = await api.ok<{ items: PageVersion[] }>('GET', `/pages/${pageId}/versions?limit=100`)
    versions += items.length
    inOrder(
      `versions of ${name}`,
      items.map((version) => version.createdAt),
      true,
      problems,
    )
    for (const version of items) within(`a version of ${name}`, version.createdAt, monitor.startedAt, Date.now())
  }
  let notifications = 0
  for (const key of ['reader', 'tabs', 'writer'] as const) {
    const { items } = await world.people[key].api.ok<{ items: Notification[] }>('GET', '/notifications?limit=100')
    notifications += items.length
    inOrder(
      `notifications of ${key}`,
      items.map((item) => item.createdAt),
      true,
      problems,
    )
    for (const item of items) within(`a notification of ${key}`, item.createdAt, monitor.startedAt, Date.now())
  }
  for (const person of people) {
    const open = person.name in CLOCKS ? person.openTabs()[0] : undefined
    if (open) await sameLists(run, person.name, open, problems)
  }
  results.add(
    'times and order come from the server',
    `${comments} comments (${byWrongClocks} by people whose clock is wrong), ${versions} versions, ${notifications} notifications`,
    problems,
  )
}

/** The panels beside a page, from top to bottom. */
async function lists(tab: Tab): Promise<{ versions: string[]; threads: string[] }> {
  const { page } = tab
  const ids = (selector: string, attribute: string) =>
    page
      .locator(selector)
      .evaluateAll((elements, name) => elements.map((element) => element.getAttribute(name) ?? ''), attribute)
  const show = async (button: string, panel: string, content: string) => {
    if (!(await page.getByTestId(panel).isVisible())) await page.getByTestId(button).click()
    await page.locator(content).first().waitFor({ timeout: 15_000 })
  }
  await show(
    'open-versions',
    'versions-panel',
    '[data-testid^="version-row-"]:not([data-testid="version-row-current"]), [data-testid="versions-empty"], [data-testid="versions-error"]',
  )
  const versions = await ids('[data-testid^="version-row-"]', 'data-testid')
  await show(
    'open-comments',
    'comments-panel',
    '[data-testid="comments-panel"] [data-thread-id], [data-testid="comments-empty"]',
  )
  const threads = await ids('[data-testid="comments-panel"] .tp-comments-panel-item', 'data-thread-id')
  return { versions, threads }
}

/** A person whose clock is wrong sees versions and comments in the same order as somebody whose clock is right. */
async function sameLists(
  run: Run,
  name: string,
  { tab, pageId }: { tab: Tab; pageId: string },
  problems: string[],
): Promise<void> {
  const { world, monitor, ledger } = run
  const right = await Tab.open(world.people.writer.context, { monitor, ledger, url: config.url, who: 'right clock' })
  await right.goto(pageId)
  let seen: unknown[] = []
  // A version can be saved between the two looks.
  await until(
    async () => {
      seen = [await lists(tab), await lists(right)]
      return JSON.stringify(seen[0]) === JSON.stringify(seen[1])
    },
    20_000,
    'the same lists',
    1000,
  ).catch(() => {
    problems.push(`${PEOPLE[name as PersonKey].name} sees other lists: ${JSON.stringify(seen)}`)
  })
  await right.page.close()
}
