import type { PageVersion } from '@twigpage/schema/api'
import type { Tab } from './browser.ts'
import { command } from './commands.ts'
import { config, short } from './config.ts'
import { ready } from './http.ts'
import type { FaultName } from './monitor.ts'
import type { Closer, Commuter } from './persons.ts'
import type { Run } from './rules.ts'
import { errorText, sleep } from './util.ts'
import { guardedGrants } from './world.ts'

/** What goes wrong, and what an administrator does, while everybody works. Times are shares of the whole run. */

const DATABASE_AT = 0.22
const OFFLINE_MS = short ? 8000 : 20_000

interface Step {
  name: string
  at: number
  run(): Promise<void>
}

export async function runSchedule(run: Run, people: { commuter: Commuter; closer: Closer }): Promise<void> {
  const { commands } = config
  const { monitor } = run
  const restart =
    (name: FaultName, line: string | null): Step['run'] =>
    async () => {
      if (!line) return monitor.note(`no command to restart: ${name}`)
      const fault = monitor.begin(name)
      await command(line)
      await ready(config.url)
      fault.end = Date.now()
      monitor.note(`${name} restarted, everything answers again after ${fault.end - fault.start} ms`)
    }
  const alone: Promise<void>[] = []
  let tabs: Promise<Tab[]> | null = null
  const steps: Step[] = [
    {
      name: 'offline',
      // Her network comes back while the database restarts: the hardest moment to connect. Goes on beside the others.
      at: DATABASE_AT - (OFFLINE_MS - 1000) / config.durationMs,
      async run() {
        const work = people.commuter.loseNetwork(OFFLINE_MS)
        alone.push(work.catch((error) => run.records.violation('network not cut', errorText(error))))
      },
    },
    {
      name: 'prepare the kill',
      at: 0.3,
      async run() {
        if (commands.killApp && commands.startApp && !config.without.has('kill')) tabs = people.closer.prepare()
      },
    },
    { name: 'database', at: DATABASE_AT, run: restart('database', commands.restartDatabase) },
    { name: 'kill', at: 0.42, run: async () => void (tabs && (await killApp(run, people.closer, tabs))) },
    { name: 'purge', at: 0.55, run: () => purge(run) },
    { name: 'storage', at: 0.68, run: restart('storage', commands.restartStorage) },
    { name: 'withdraw', at: 0.8, run: () => withdraw(run) },
  ]
  // The version is saved early, so that a lot happens between it and the moment it is restored.
  let version: PageVersion | null = null
  let savedAt = 0
  const admin = run.world.people.admin.api
  const restored = run.world.pages.restored
  steps.push(
    {
      name: 'version',
      at: 0.16,
      async run() {
        version = await admin.ok<PageVersion>('POST', `/pages/${restored}/versions`, { name: 'Before the meeting' })
        savedAt = Date.now()
        monitor.note('saved a named version')
      },
    },
    {
      name: 'restore',
      at: 0.6,
      async run() {
        if (!version) return
        run.restore = { startedAt: Date.now(), endedAt: null, versionId: version.id, savedAt }
        await admin.ok('POST', `/versions/${version.id}/restore`)
        run.restore.endedAt = Date.now()
        monitor.note('restored the named version while others edit the page')
      },
    },
  )

  for (const step of steps.sort((a, b) => a.at - b.at)) {
    if (config.without.has(step.name)) continue
    await sleep(monitor.startedWorkAt + step.at * config.durationMs - Date.now())
    await step.run()
  }
  await sleep(monitor.startedWorkAt + config.durationMs - Date.now())
  await Promise.all(alone)
}

/** A hard kill: the process gets no chance to save anything. */
async function killApp(run: Run, closer: Closer, prepared: Promise<Tab[]>): Promise<void> {
  const { killApp: kill, startApp: start } = config.commands
  const { monitor } = run
  if (!kill || !start) return
  const tabs = await prepared
  let fault = null as ReturnType<typeof monitor.begin> | null
  await closer.beforeKill(tabs, async () => {
    fault = monitor.begin('kill')
    await command(kill)
    const killedAt = Date.now()
    run.down = { from: killedAt, to: Number.POSITIVE_INFINITY }
    return killedAt
  })
  monitor.note('killed the app')
  await sleep(short ? 1500 : 5000)
  run.down!.to = Date.now()
  await command(start)
  await ready(config.url)
  fault!.end = Date.now()
  monitor.note(`the app answers again ${fault!.end - run.down!.from} ms after the kill`)
}

/** Deleting for good is for administrators only. Full access to the page is not enough, because its history goes too. */
async function purge(run: Run): Promise<void> {
  const { world, ledger, records, monitor } = run
  const { admin, writer } = world.people
  const create = async (title: string, parentId: string | null) => {
    const id = crypto.randomUUID()
    const mark = ledger.create('admin', 'rest', id, 'on a page that is deleted for good')
    await admin.api.ok('POST', '/pages', {
      id,
      spaceId: world.spaceId,
      parentId,
      title,
      markdown: `Soon gone: ${mark.text}`,
    })
    ledger.confirm(mark)
    return { id, mark }
  }
  const above = await create('To be deleted for good', null)
  const below = await create('Goes with it', above.id)
  await admin.api.ok('PUT', `/pages/${above.id}/grants`, {
    grants: [admin, writer].map(({ id }) => ({ subject: { kind: 'user', id }, role: 'full' })),
  })
  // Full access is enough for the trash, from where everything can come back.
  await writer.api.ok('DELETE', `/pages/${above.id}`)
  const refused = await writer.api.send('DELETE', `/pages/${above.id}/permanently`)
  records.refusals.push({ who: 'writer', what: 'delete a page for good', status: refused.status })
  if (refused.status !== 403)
    records.violation('somebody who is no administrator could delete for good', `status ${refused.status}`)
  await admin.api.ok('DELETE', `/pages/${above.id}/permanently`)
  run.purged = { pageIds: [above.id, below.id], marks: [above.mark, below.mark] }
  monitor.note('an administrator deleted a page for good')
}

/** Takes the access to one page away from a person who is typing there. */
async function withdraw(run: Run): Promise<void> {
  const { people, agents, pages } = run.world
  const withdrawal: Run['withdrawal'] = { sentAt: Date.now(), answeredAt: null }
  run.withdrawal = withdrawal
  await people.admin.api.ok('PUT', `/pages/${pages.guarded}/grants`, { grants: guardedGrants(people, agents, false) })
  withdrawal.answeredAt = Date.now()
  run.monitor.note('withdrew the access of one person while she types')
}
