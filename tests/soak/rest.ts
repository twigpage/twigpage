import { createHash, randomBytes } from 'node:crypto'
import type { FileInfo, QueryResult, Page as WikiPage } from '@twigpage/schema/api'
import { config } from './config.ts'
import { type Answer, type ApiClient, NoAnswer, withToken } from './http.ts'
import { emptyValue, end, type Write } from './records.ts'
import type { Run } from './rules.ts'
import { Random, sleep } from './util.ts'
import { optionId, property, TAGS_OF } from './world.ts'

/** Two classic programs that use the HTTP API with an access token, and repeat requests as such programs do. */

const PAUSE_MS = 700

const attempt = async <T>(request: Promise<Answer<T>>): Promise<Answer<T> | null> =>
  request.catch((error: unknown) => {
    if (error instanceof NoAnswer) return null
    throw error
  })

/** Ends a write after one or more requests for the same thing. */
function settle(write: Write<unknown>, answers: (Answer<unknown> | null)[]): void {
  if (answers.some((answer) => answer && answer.status < 300)) end(write, 'acked')
  else if (answers.some((answer) => !answer || answer.status >= 500)) end(write, 'unknown')
  else end(write, 'refused')
}

class Client {
  readonly run: Run
  readonly name: string
  readonly api: ApiClient
  readonly random: Random

  constructor(run: Run, name: string) {
    this.run = run
    this.name = name
    this.api = withToken(run.monitor, config.url, name, run.world.people.admin.token)
    this.random = new Random(run.seed, name)
  }

  async loop(steps: Record<string, { weight: number; run(): Promise<void> }>): Promise<void> {
    const weights = Object.fromEntries(Object.entries(steps).map(([name, step]) => [name, step.weight]))
    while (!this.run.stopping) {
      const name = this.random.weighted(weights)
      await steps[name]!.run()
      this.run.monitor.count(`client step ${name}`)
      await sleep(this.random.around(PAUSE_MS))
    }
  }

  /** The same request several times at once. All of them must be answered in the same way. */
  async together<T>(times: number, request: () => Promise<Answer<T>>): Promise<(Answer<T> | null)[]> {
    return Promise.all(Array.from({ length: times }, () => attempt(request())))
  }
}

/** Changes properties, each request often more than once. */
export async function propertyClient(run: Run): Promise<void> {
  const client = new Client(run, 'Client 1')
  const { world, records } = run
  const own = world.rows.own.get(client.name)!
  const shared = world.rows.contested
  const write = (rowId: string, name: string, value: unknown) =>
    records.writes(records.properties, `${rowId}/${name}`, emptyValue(name)).begin(client.name, value)
  const patch = (rowId: string, body: unknown) => () => client.api.send('PATCH', `/pages/${rowId}/properties`, body)
  const id = (name: string) => property(world, name).id

  await client.loop({
    own: {
      weight: 4,
      async run() {
        const number = client.random.int(100_000)
        const done = client.random.next() < 0.5
        const open = [write(own, 'Estimate', number), write(own, 'Done', done)]
        const answers = await client.together(
          1 + client.random.int(3),
          patch(own, { set: { [id('Estimate')]: number, [id('Done')]: done } }),
        )
        for (const entry of open) settle(entry, answers)
      },
    },
    shared: {
      weight: 3,
      async run() {
        const number = client.random.int(100_000)
        const entry = write(shared, 'Estimate', number)
        settle(entry, await client.together(2, patch(shared, { set: { [id('Estimate')]: number } })))
      },
    },
    tags: {
      weight: 4,
      async run() {
        const tag = client.random.pick(TAGS_OF.client())
        const add = client.random.next() < 0.6
        const entry = write(shared, `Tags/${tag}`, add)
        const change = { [id('Tags')]: [optionId(property(world, 'Tags'), tag)] }
        settle(entry, await client.together(2, patch(shared, add ? { add: change } : { remove: change })))
      },
    },
    list: { weight: 2, run: () => readAllRows(client) },
  })
}

/** Reads the whole database in small parts while others change it. No row may come twice or be left out. */
async function readAllRows(client: Client): Promise<void> {
  const { world, records } = client.run
  const seen: string[] = []
  let cursor: string | null = null
  do {
    const answer: Answer<QueryResult> | null = await attempt(
      client.api.send<QueryResult>('POST', `/databases/${world.database.id}/query`, { limit: 3, cursor }),
    )
    if (!answer || answer.status >= 300) return
    seen.push(...answer.body.rows.map((row) => row.id))
    cursor = answer.body.nextCursor
  } while (cursor)
  const missing = [world.rows.contested, ...world.rows.own.values()].filter((id) => !seen.includes(id))
  if (new Set(seen).size !== seen.length || missing.length > 0)
    records.violation(
      'database read in parts is incomplete',
      `${seen.length} rows, missing ${missing.join(' ') || 'none'}`,
    )
}

/** Creates pages with ids it has chosen itself, renames and moves them, and uploads files. */
export async function pageClient(run: Run): Promise<void> {
  const client = new Client(run, 'Client 2')
  const { world, records, ledger } = run
  const mine = () => [...records.pages.values()].filter((page) => page.by === client.name)

  await client.loop({
    create: {
      weight: 4,
      async run() {
        const id = crypto.randomUUID()
        const mark = ledger.create(client.name, 'rest', id, 'content of a page')
        const title = `Page of a program ${ledger.create(client.name, 'rest', 'title').text}`
        const parentId = client.random.pick(world.folders)
        const body = { id, spaceId: world.spaceId, parentId, title, markdown: `Text ${mark.text}` }
        let created = 0
        let there = false
        // As often as it takes: the id makes sure that only one page comes out of it.
        for (let round = 0; round < 60 && !there; round++) {
          const answers = await client.together(3, () => client.api.send<WikiPage>('POST', '/pages', body))
          created += answers.filter((answer) => answer && answer.status < 300).length
          there = created > 0 || answers.some((answer) => answer?.status === 409)
          const odd = answers.find(
            (answer) => answer && answer.status >= 400 && answer.status < 500 && ![409, 429].includes(answer.status),
          )
          if (odd) records.violation('page not created', `${odd.status} ${JSON.stringify(odd.body).slice(0, 200)}`)
          if (!there) await sleep(1000)
        }
        if (created > 1) records.violation('page created more than once', `${id}: ${created} success answers`)
        if (!there) {
          mark.state = 'unknown'
          return
        }
        ledger.confirm(mark)
        records.addPage({
          id,
          by: client.name,
          byUserId: world.people.admin.id,
          agent: true,
          contentMark: mark.text,
          temporary: false,
          parentId,
          title,
        })
      },
    },
    rename: {
      weight: 3,
      async run() {
        const pages = mine()
        if (pages.length === 0) return
        const page = client.random.pick(pages)
        const title = `Page of a program ${ledger.create(client.name, 'rest', 'title').text}`
        const entry = page.titles.begin(client.name, title)
        settle(entry, await client.together(2, () => client.api.send('PATCH', `/pages/${page.id}`, { title })))
      },
    },
    move: {
      weight: 3,
      async run() {
        const pages = mine()
        if (pages.length === 0) return
        const page = client.random.pick(pages)
        const parentId = client.random.pick(world.folders)
        const entry = page.parents.begin(client.name, parentId)
        const body = { spaceId: world.spaceId, parentId, after: null }
        settle(entry, await client.together(2, () => client.api.send('POST', `/pages/${page.id}/move`, body)))
      },
    },
    upload: {
      weight: 1,
      async run() {
        const bytes = randomBytes(50_000 + client.random.int(500_000))
        const name = `program-${client.random.int(1_000_000)}.bin`
        const form = new FormData()
        form.append('file', new Blob([bytes]), name)
        const pageId = world.pages.second
        const answer = await attempt(client.api.send<FileInfo>('POST', `/pages/${pageId}/files`, form, { raw: true }))
        if (!answer || answer.status >= 300) return
        const sha256 = createHash('sha256').update(bytes).digest('hex')
        records.files.push({ id: answer.body.id, name, pageId, by: client.name, sha256 })
      },
    },
  })
}
