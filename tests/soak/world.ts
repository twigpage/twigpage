import { type Browser, type BrowserContext, chromium } from '@playwright/test'
import type {
  CreatedToken,
  CreatedWebhook,
  Database,
  Me,
  Property,
  Space,
  Page as WikiPage,
} from '@twigpage/schema/api'
import type { TwigpagePartialBlock } from '@twigpage/schema/editor'
import { shiftClock } from './browser.ts'
import { config } from './config.ts'
import { ApiClient, ready, withToken } from './http.ts'
import type { Ledger, Mark } from './ledger.ts'
import type { Monitor } from './monitor.ts'
import { CLOCKS, PEOPLE, PERSON_KEYS, type PersonKey } from './people.ts'

/** Everything the run works with: people with browsers, agents with tokens, pages with known blocks, a database. */

export interface Person {
  key: PersonKey
  id: string
  name: string
  email: string | null
  context: BrowserContext
  /** The API as the web app uses it, with the session of the browser. */
  api: ApiClient
  /** Access token of this person, for checks after a fault that must not depend on the browser. */
  tokenApi: ApiClient
  token: string
}

export interface AgentAccount {
  name: string
  userId: string
  token: string
  api: ApiClient
}

/** Pages people and agents work on together. */
export type WorkPage = 'main' | 'second' | 'restored' | 'guarded' | 'quiet'
export const WORK_PAGES: readonly WorkPage[] = ['main', 'second', 'restored', 'guarded', 'quiet']
/**
 * Agents stay away from the page `quiet`: an edit of an agent is stored at once, together with everything people have
 * typed there, so only a page without agents shows what happens to text that the server has not stored yet.
 */
export const AGENT_PAGES: readonly WorkPage[] = ['main', 'second', 'restored', 'guarded']

/** People who type, and the letter they type into the paragraph everybody shares. */
export const TYPISTS = { writer: 'β', offline: 'γ', reloader: 'δ', tabs: 'ε', leaver: 'η', closer: 'θ' } as const
export type TypistKey = keyof typeof TYPISTS
export const TYPIST_KEYS = Object.keys(TYPISTS) as TypistKey[]

/** Who has a place on which page. */
export const PLACES: Record<WorkPage, readonly TypistKey[]> = {
  main: ['writer', 'offline', 'tabs'],
  second: ['reloader', 'tabs', 'writer'],
  restored: ['reloader', 'writer'],
  guarded: ['leaver', 'writer'],
  quiet: ['closer'],
}

export const notesOf = (key: TypistKey) => `Notes of ${PEOPLE[key].name}`
export const ownBlock = (key: TypistKey) => `own-${key}`
export const todoBlock = (key: TypistKey, n: number) => `todo-${key}-${n}`
/** Options of the property Tags. Each writer has own ones, so adding and removing must not disturb each other. */
export const TAGS_OF = {
  agent: (index: number) => [0, 1, 2, 3, 4, 5].map((n) => `Tag${index * 6 + n}`),
  client: () => Array.from({ length: 10 }, (_, n) => `Tag${30 + n}`),
}
export const SHARED_BLOCK = 'shared'
export const TABLE_BLOCK = 'table'
export const TABLE_COLUMNS = 3
/** The word only the hidden page contains. The reader must never meet it. */
export const SECRET_TITLE = 'Kingfisher'

export interface World {
  people: Record<PersonKey, Person>
  agents: AgentAccount[]
  browser: Browser
  spaceId: string
  pages: Record<WorkPage, string>
  fixed: Map<string, { pageId: string; mark: Mark; text: string }>
  treeRoot: string
  folders: string[]
  database: Database
  rows: { contested: string; own: Map<string, string> }
  webhook: CreatedWebhook | null
}

/** A column of the table belongs to nobody; a row belongs to one typist, the last row to the agents. */
export const tableRowOf = (page: WorkPage, key: TypistKey): number => PLACES[page].indexOf(key) + 1
export const agentTableRow = (page: WorkPage): number => PLACES[page].length + 1

const paragraph = (id: string, text: string): TwigpagePartialBlock =>
  ({ id, type: 'paragraph', content: text }) as TwigpagePartialBlock

function workPage(page: WorkPage, fixed: string[]): TwigpagePartialBlock[] {
  const typists = PLACES[page]
  const half = Math.ceil(fixed.length / 2)
  const row = (first: string) => ({ cells: [first, ...Array.from({ length: TABLE_COLUMNS - 1 }, () => '')] })
  return [
    { id: 'title', type: 'heading', props: { level: 2 }, content: `Working page ${page}` },
    ...fixed.slice(0, half).map((text, index) => paragraph(`fixed-${index}`, text)),
    ...typists.map((key) => paragraph(ownBlock(key), `${notesOf(key)}:`)),
    paragraph(SHARED_BLOCK, 'Everybody types here:'),
    ...typists.flatMap((key) =>
      [1, 2].map((n) => ({
        id: todoBlock(key, n),
        type: 'checkListItem',
        props: { checked: false },
        content: `Task ${n} of ${PEOPLE[key].name}`,
      })),
    ),
    {
      id: TABLE_BLOCK,
      type: 'table',
      content: {
        type: 'tableContent',
        rows: [row('Who'), ...typists.map((key) => row(PEOPLE[key].name)), row('Agents')],
      },
    },
    ...fixed.slice(half).map((text, index) => paragraph(`fixed-${half + index}`, text)),
  ] as TwigpagePartialBlock[]
}

export async function createWorld(monitor: Monitor, ledger: Ledger): Promise<World> {
  await ready(config.url)
  const browser = await chromium.launch({
    headless: config.headless,
    ...(config.chromium ? { executablePath: config.chromium } : {}),
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  })
  const { signIn } = (await import(config.signInModule)) as typeof import('./sign-in.ts')
  const people = {} as Record<PersonKey, Person>
  for (const key of PERSON_KEYS) {
    const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1280, height: 900 } })
    if (CLOCKS[key]) await context.addInitScript(shiftClock, CLOCKS[key])
    const page = await context.newPage()
    // Setting up measures nothing, so a busy machine may take its time.
    page.setDefaultTimeout(120_000)
    await signIn(page, { key, name: PEOPLE[key].name }, config.url)
    const me = (await (await context.request.get(`${config.url}/api/v1/me`)).json()) as Me
    await page.close()
    const cookies = (await context.cookies(config.url)).map((cookie) => `${cookie.name}=${cookie.value}`).join('; ')
    const api = new ApiClient(monitor, config.url, key, { cookie: cookies, 'x-csrf-token': me.csrfToken })
    const { token } = await api.ok<CreatedToken>('POST', '/me/tokens', {
      name: 'Soak test',
      scope: 'write',
      expiresInDays: 2,
    })
    people[key] = {
      key,
      id: me.user.id,
      name: me.user.name,
      email: me.email,
      context,
      api,
      token,
      tokenApi: withToken(monitor, config.url, `${key} (token)`, token),
    }
  }
  const admin = people.admin.api
  monitor.note(`signed in ${PERSON_KEYS.length} people`)

  const agents: AgentAccount[] = []
  for (let n = 1; n <= config.agents; n++) {
    const name = `Agent ${n}`
    // The first agent works with a person's own token: the history must tell the two apart.
    if (n === 1) {
      const { token } = await people.writer.api.ok<CreatedToken>('POST', '/me/tokens', {
        name,
        scope: 'write',
        expiresInDays: 2,
      })
      agents.push({ name, userId: people.writer.id, token, api: withToken(monitor, config.url, name, token) })
      continue
    }
    const account = await admin.ok<{ id: string }>('POST', '/admin/service-accounts', { name })
    const { token } = await admin.ok<CreatedToken>('POST', `/admin/users/${account.id}/tokens`, {
      name,
      scope: 'write',
      expiresInDays: 2,
    })
    agents.push({ name, userId: account.id, token, api: withToken(monitor, config.url, name, token) })
  }

  const user = (id: string, role: string) => ({ subject: { kind: 'user', id }, role })
  const editors = [...TYPIST_KEYS.map((key) => people[key].id), ...agents.slice(1).map((agent) => agent.userId)]
  const space = await admin.ok<Space>('POST', '/spaces', {
    name: 'Soak test',
    grants: [...editors.map((id) => user(id, 'edit')), user(people.reader.id, 'view')],
  })

  const fixed: World['fixed'] = new Map()
  const pages = {} as Record<WorkPage, string>
  for (const name of WORK_PAGES) {
    const id = crypto.randomUUID()
    const texts = Array.from({ length: 12 }, (_, n) => {
      const mark = ledger.create('setup', 'rest', id, 'fixed text')
      const text = `Fixed text ${n} that nobody changes ${mark.text}.`
      fixed.set(`${id}/fixed-${n}`, { pageId: id, mark, text })
      return { mark, text }
    })
    await admin.ok<WikiPage>('POST', '/pages', {
      id,
      spaceId: space.id,
      title: name === 'guarded' ? `${SECRET_TITLE} page` : `Working page ${name}`,
      blocks: workPage(
        name,
        texts.map((entry) => entry.text),
      ),
    })
    ledger.confirm(...texts.map((entry) => entry.mark))
    pages[name] = id
  }
  // The guarded page has its own permissions: the reader may not know about it, and one person loses access later.
  await admin.ok('PUT', `/pages/${pages.guarded}/grants`, { grants: guardedGrants(people, agents, true) })

  const treeRoot = await admin.ok<WikiPage>('POST', '/pages', { spaceId: space.id, title: 'Tree' })
  const folders: string[] = []
  for (let n = 1; n <= 5; n++)
    folders.push(
      (await admin.ok<WikiPage>('POST', '/pages', { spaceId: space.id, parentId: treeRoot.id, title: `Folder ${n}` }))
        .id,
    )

  const option = (name: string) => ({ id: `opt${name.toLowerCase()}`, name, color: 'blue' })
  const database = await admin.ok<Database>('POST', '/databases', {
    spaceId: space.id,
    parentId: null,
    title: 'Tasks',
    properties: [
      { name: 'Notes', type: 'text', config: {} },
      { name: 'Estimate', type: 'number', config: {} },
      { name: 'Priority', type: 'select', config: { options: ['High', 'Medium', 'Low'].map(option) } },
      {
        name: 'Tags',
        type: 'multi_select',
        config: { options: Array.from({ length: 40 }, (_, n) => option(`Tag${n}`)) },
      },
      { name: 'Owner', type: 'person', config: { single: false, notify: true } },
      { name: 'Done', type: 'checkbox', config: {} },
    ],
  })
  const addRow = async (title: string) =>
    (await admin.ok<WikiPage>('POST', '/pages', { spaceId: space.id, parentId: database.id, title })).id
  const own = new Map<string, string>()
  for (const name of [...agents.map((agent) => agent.name), 'Client 1', 'Client 2', PEOPLE.writer.name])
    own.set(name, await addRow(`Row of ${name}`))
  const rows = { contested: await addRow('Row of everybody'), own }

  // The reader hears about changes of the main page.
  await people.reader.api.ok('PUT', `/pages/${pages.main}/watch`)

  let webhook: CreatedWebhook | null = null
  if (config.webhook.url)
    webhook = await admin.ok<CreatedWebhook>('POST', '/webhooks', {
      name: 'Soak test',
      url: config.webhook.url,
      events: [
        'page.created',
        'page.updated',
        'page.moved',
        'page.deleted',
        'page.restored',
        'page.content_changed',
        'properties.changed',
        'comment.created',
        'comment.resolved',
      ],
      scopeId: space.id,
    })
  monitor.note(`created ${WORK_PAGES.length} working pages, a tree, a database${webhook ? ' and a webhook' : ''}`)
  return {
    people,
    agents,
    browser,
    spaceId: space.id,
    pages,
    fixed,
    treeRoot: treeRoot.id,
    folders,
    database,
    rows,
    webhook,
  }
}

/** Grants of the guarded page, with or without the person who leaves. */
export function guardedGrants(people: World['people'], agents: readonly AgentAccount[], withLeaver: boolean) {
  const user = (id: string, role: string) => ({ subject: { kind: 'user', id }, role })
  return [
    user(people.admin.id, 'full'),
    user(people.writer.id, 'edit'),
    ...agents.slice(1).map((agent) => user(agent.userId, 'edit')),
    ...(withLeaver ? [user(people.leaver.id, 'edit')] : []),
  ]
}

export const property = (world: World, name: string): Property => {
  const found = world.database.properties.find((entry) => entry.name === name)
  if (!found) throw new Error(`No property ${name}`)
  return found
}
export const optionId = (prop: Property, name: string): string => {
  const found = (prop.config as { options?: { id: string; name: string }[] }).options?.find(
    (entry) => entry.name === name,
  )
  if (!found) throw new Error(`No option ${name}`)
  return found.id
}
