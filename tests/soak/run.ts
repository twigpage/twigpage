/**
 * Soak test: agents, people in real browsers and programs work on the same pages at the same time, while the app is
 * killed, the database and the storage restart, somebody loses the network, an old version is restored and access is
 * withdrawn. At the end everything that was confirmed must be there exactly once, and everybody must see the same.
 *
 *   node tests/soak/run.ts [--duration 600|10m] [--seed 1] [--agents 5] [--without kill,storage] [--kills 10]
 *     [--out folder]
 *
 * It runs against a complete installation, never against one with real content: it creates a space, a database, access
 * tokens, service accounts and a webhook, and deletes nothing afterwards. `stack/run.sh` starts a throwaway installation
 * and sets all of these environment variables:
 *
 *   SOAK_URL               address of the installation
 *   SOAK_SIGN_IN           module with `signIn(page, person, url)` for another sign-in provider than the one in stack/
 *   CHROMIUM_PATH          browser, if Playwright has none of its own
 *   SOAK_KILL_APP          shell command that kills the app hard, for example `docker kill wiki-app-1`
 *   SOAK_START_APP         starts it again, for example `docker start wiki-app-1`
 *   SOAK_RESTART_DATABASE  SOAK_RESTART_STORAGE: restart these services
 *   SOAK_APP_MEMORY        prints the memory of the app in bytes
 *   SOAK_APP_LOG           prints the log of the app
 *   SOAK_SQL               runs the SQL it reads from its input, for example `docker exec -i db psql -U twigpage -At`
 *   SOAK_WEBHOOK_URL       address of this test as the app reaches it, and SOAK_WEBHOOK_PORT, where it listens (3190)
 *   SOAK_MAIL_URL          address of the Mailpit that receives the mails
 *   SOAK_LIMITS_MS         limits for the 95th percentile of `key`, `edit` and `seen`, see `config.ts`
 *
 * Without a command, the fault or check that needs it is left out, and the report says so. The result is in
 * `report.md` and `report.json`; `ledger.json` lists every text that was written, `events.jsonl` who did what when. The
 * same seed gives the same choices, but not the same order of events.
 */
import { Agent } from './agents.ts'
import { checkClocks } from './checks-clock.ts'
import {
  checkAgentBlocks,
  checkBlocks,
  checkMarks,
  checkScreens,
  checkSearch,
  checkVersions,
  type FinalPage,
  finalPages,
} from './checks-content.ts'
import { checkCoverage, checkErrors, checkLog, checkMemory, checkTimes } from './checks-system.ts'
import {
  checkComments,
  checkFiles,
  checkNotifications,
  checkProperties,
  checkPurged,
  checkReader,
  checkTree,
  checkWebhooks,
} from './checks-wiki.ts'
import { config, short } from './config.ts'
import { runSchedule } from './faults.ts'
import { ready } from './http.ts'
import { Ledger } from './ledger.ts'
import { watchMemory } from './memory.ts'
import { Monitor } from './monitor.ts'
import { Closer, Commuter, Leaver, Reader, Reloader, TwoTabs, Writer } from './persons.ts'
import { Receiver } from './receiver.ts'
import { Records } from './records.ts'
import { writeReport } from './report.ts'
import { pageClient, propertyClient } from './rest.ts'
import { Results } from './results.ts'
import type { Actor, Run } from './rules.ts'
import { checkSaved, type KillRound } from './saved.ts'
import { errorText, sleep, until } from './util.ts'
import { createWorld } from './world.ts'

const monitor = new Monitor()
const ledger = new Ledger()
const results = new Results()
console.log(`Soak test of ${config.url}: ${config.durationMs / 1000} s, seed ${config.seed}`)

const receiver = config.webhook.url ? new Receiver(config.webhook.port) : null
const world = await createWorld(monitor, ledger)
if (receiver && world.webhook) receiver.secret = world.webhook.secret
const run: Run = {
  world,
  ledger,
  monitor,
  records: new Records(),
  seed: config.seed,
  stopping: false,
  restore: null,
  withdrawal: null,
  purged: null,
  down: null,
  probes: [],
}
const memory = watchMemory(monitor, config.commands.appMemory, short ? 3000 : 10_000)

const commuter = new Commuter(run, 'offline')
const closer = new Closer(run, 'closer')
const people: Actor[] = [
  new Writer(run, 'writer'),
  commuter,
  new Reloader(run, 'reloader'),
  new TwoTabs(run, 'tabs'),
  new Leaver(run, 'leaver'),
  closer,
  new Reader(run),
]
const agents = world.agents.map((account, index) => new Agent(run, config.url, account, index))

/** An actor that gives up is a finding, too. The others go on. */
const guard = (name: string, work: Promise<void>) =>
  work.catch((error: unknown) => {
    run.records.violation(
      'an actor gave up',
      `${name}: ${errorText(error)} ${(error as Error).stack?.split('\n').slice(1, 4).join(' ')}`,
    )
  })

monitor.startedWorkAt = Date.now()
monitor.note('everybody starts')
const working = [
  ...people.map((person) => guard(person.name, person.work())),
  ...agents.map((agent) => guard(agent.name, agent.work())),
  guard('Client 1', propertyClient(run)),
  guard('Client 2', pageClient(run)),
]
await guard('schedule', runSchedule(run, { commuter, closer }))
run.stopping = true
monitor.note('everybody finishes')
await Promise.race([Promise.all(working), sleep(300_000)])
await ready(config.url)
monitor.note('checking')

/** A check that breaks is a failed check, not the end of the others. */
async function check(name: string, work: () => Promise<void> | void): Promise<void> {
  try {
    await work()
  } catch (error) {
    results.add(`${name} could not be checked`, errorText(error), [(error as Error).stack ?? errorText(error)])
  }
}

let pages: FinalPage[] = []
await check('content', async () => {
  // Messages on their way to the server arrive within a moment; then the content must not change any more.
  let before = ''
  await until(
    async () => {
      pages = await finalPages(run)
      const now = JSON.stringify(pages)
      const still = now === before
      before = now
      return still
    },
    30_000,
    'the pages to stay as they are',
    1000,
  )
  checkMarks(run, results, pages)
  checkBlocks(run, results, pages)
  await checkAgentBlocks(run, results, pages)
})
await check('browsers', () => checkScreens(run, results, pages, people))
await check('search', () => checkSearch(run, results, pages))
await check('tree', () => checkTree(run, results))
await check('deleted pages', () => checkPurged(run, results))
await check('properties', () => checkProperties(run, results))
await check('comments', () => checkComments(run, results))
await check('files', () => checkFiles(run, results))
await check('versions', () => checkVersions(run, results, pages))
if (receiver) await check('webhooks', () => checkWebhooks(run, results, receiver))
await check('notifications', () => checkNotifications(run, results))
await check('clocks', () => checkClocks(run, results, people))
await check('readers', () => checkReader(run, results, pages))
checkCoverage(run, results)
checkTimes(run, results)
await memory.stop()
checkMemory(run, results, memory.samples)
// Last, because it kills the app again and again. Nobody else is there any more.
let kills: KillRound[] = []
await check('"Saved"', async () => {
  for (const { tab } of people.flatMap((person) => person.openTabs())) await tab.page.close({ runBeforeUnload: false })
  kills = await checkSaved(run, results, config.kills ?? (short ? 5 : 10))
})
checkErrors(run, results)
await check('log', () => checkLog(run, results))

await world.browser.close()
await receiver?.close()
const out = await writeReport(run, results, { memory: memory.samples, receiver, pages, kills })
console.log(`${results.ok ? 'Passed' : 'FAILED'}. Report: ${out}/report.md`)
process.exit(results.ok ? 0 : 1)
