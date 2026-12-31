import type { Grant } from '@twigpage/schema/api'
import type { App } from '../app.ts'
import { createSession } from '../auth/sessions.ts'
import { newId } from '../core/ids.ts'
import { SESSION_COOKIE } from '../core/sessions.ts'
import { createExampleDatabases } from './example-databases.ts'
import { TEST_PEOPLE } from './provider.ts'

/**
 * Fills an empty installation with a neutral example workspace through the HTTP API, as Ada Admin. The test people are
 * created with the subjects of the test sign-in provider, so signing in there gives the same accounts.
 */

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
interface Client {
  call<T = Record<string, unknown>>(method: Method, path: string, body?: unknown): Promise<T>
  /** Whether a route exists, given as registered, for example `/pages/:id/threads`. */
  has(method: Method, path: string): boolean
}

function client(app: App, cookie: string, csrfToken: string): Client {
  return {
    async call(method, path, body) {
      const response = await app.http.inject({
        method,
        url: `/api/v1${path}`,
        headers: {
          cookie,
          'x-csrf-token': csrfToken,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { payload: JSON.stringify(body) }),
      })
      if (response.statusCode >= 300) throw new Error(`${method} ${path}: ${response.statusCode} ${response.body}`)
      return response.json()
    },
    has: (method, path) => app.http.hasRoute({ method, url: `/api/v1${path}` }),
  }
}

const skipped: string[] = []
/** Runs a step only if its routes exist. */
async function step(api: Client, name: string, routes: [Method, string][], run: () => Promise<void>): Promise<void> {
  const missing = routes.filter(([method, path]) => !api.has(method, path))
  if (missing.length) {
    skipped.push(`${name} (missing ${missing.map(([m, p]) => `${m} ${p}`).join(', ')})`)
    console.log(`Skipped: ${name}`)
    return
  }
  await run()
  console.log(`Done: ${name}`)
}

const text = (value: string, styles: Record<string, boolean | string> = {}) => ({ type: 'text', text: value, styles })
const paragraph = (...content: unknown[]) => ({ type: 'paragraph', content })

/** One page with every block and inline type the editor knows. */
function showcase(ids: { people: Record<string, string>; linkedPage: string }) {
  return [
    { type: 'heading', props: { level: 1 }, content: [text('Every kind of block')] },
    paragraph(
      text('Plain, '),
      text('bold', { bold: true }),
      text(', '),
      text('italic', { italic: true }),
      text(', '),
      text('underlined', { underline: true }),
      text(', '),
      text('struck', { strike: true }),
      text(', '),
      text('code', { code: true }),
      text(' and '),
      text('coloured', { textColor: 'blue', backgroundColor: 'yellow' }),
      text(' text, with a '),
      { type: 'link', href: 'https://example.com/', content: [text('link')] },
      text('.'),
    ),
    paragraph(
      text('Mentions: '),
      { type: 'userMention', props: { userId: ids.people.ben } },
      text(' wrote '),
      { type: 'pageMention', props: { pageId: ids.linkedPage, blockId: '' } },
      text(' on '),
      { type: 'dateMention', props: { date: '2030-01-31', end: '' } },
      text('. Inline maths: '),
      { type: 'inlineMath', props: { source: 'e^{i\\pi} + 1 = 0' } },
    ),
    { type: 'heading', props: { level: 2 }, content: [text('Lists')] },
    {
      type: 'bulletListItem',
      content: [text('A bullet')],
      children: [{ type: 'bulletListItem', content: [text('Nested')] }],
    },
    { type: 'numberedListItem', content: [text('First step')] },
    { type: 'numberedListItem', content: [text('Second step')] },
    { type: 'checkListItem', props: { checked: true }, content: [text('Done')] },
    { type: 'checkListItem', props: { checked: false }, content: [text('Still open')] },
    {
      type: 'toggleListItem',
      content: [text('A toggle')],
      children: [paragraph(text('Hidden until opened.'))],
    },
    { type: 'heading', props: { level: 3 }, content: [text('Quotes, callouts and code')] },
    { type: 'quote', content: [text('Simple things should be simple.')] },
    { type: 'callout', props: { icon: '💡', backgroundColor: 'blue' }, content: [text('A callout with a tip.')] },
    {
      type: 'codeBlock',
      props: { language: 'typescript' },
      content: [text("export const greet = (name: string) => 'Hello, ' + name")],
    },
    {
      type: 'mermaid',
      content: [text('flowchart LR\n  Draft --> Review --> Published')],
    },
    { type: 'math', content: [text('\\int_0^1 x^2\\,dx = \\frac{1}{3}')] },
    { type: 'divider' },
    {
      type: 'table',
      content: {
        type: 'tableContent',
        rows: [
          { cells: [[text('Term')], [text('Meaning')]] },
          { cells: [[text('Space')], [text('Top level of the tree')]] },
          { cells: [[text('Page')], [text('Anything below it')]] },
        ],
      },
    },
    {
      type: 'columnList',
      children: [
        { type: 'column', props: { width: 1 }, children: [paragraph(text('Left column'))] },
        { type: 'column', props: { width: 1 }, children: [paragraph(text('Right column'))] },
      ],
    },
    {
      type: 'bookmark',
      props: { url: 'https://example.com/', title: 'Example Domain', description: 'A bookmark card.' },
    },
    { type: 'tableOfContents' },
    { type: 'childPages' },
    {
      type: 'unknown',
      props: { source: 'example', kind: 'embed', text: 'An imported block without a matching type', data: '{}' },
    },
  ]
}

export async function createExample(app: App): Promise<void> {
  const { db, config } = app.ctx
  const existing = await db.selectFrom('spaces').select('id').where('name', '=', 'Handbook').executeTakeFirst()
  if (existing) {
    console.log('The example workspace exists already. Use a fresh database (TWIGPAGE_DEV_DATABASE) to seed again.')
    return
  }

  // People and groups as the test provider describes them.
  const people: Record<string, string> = {}
  for (const person of TEST_PEOPLE) {
    const row = await db
      .insertInto('users')
      .values({
        id: newId(),
        issuer: config.OIDC_ISSUER,
        subject: person.id,
        name: person.name,
        email: person.email,
        is_admin: person.groups?.some((g) => config.ADMIN_GROUPS.includes(g)) ?? false,
      })
      .onConflict((oc) => oc.columns(['issuer', 'subject']).doUpdateSet({ name: person.name }))
      .returning('id')
      .executeTakeFirstOrThrow()
    people[person.id] = row.id
  }
  const groups: Record<string, string> = {}
  for (const [externalId, name] of [
    ['twigpage-admins', 'Administrators'],
    ['engineering', 'Engineering'],
    ['readers', 'Readers'],
  ] as const) {
    const row = await db
      .insertInto('groups')
      .values({ id: newId(), name, external_id: externalId })
      .onConflict((oc) => oc.column('external_id').doUpdateSet({ name }))
      .returning('id')
      .executeTakeFirstOrThrow()
    groups[externalId] = row.id
  }
  for (const person of TEST_PEOPLE)
    for (const externalId of person.groups ?? [])
      if (groups[externalId])
        await db
          .insertInto('group_members')
          .values({ group_id: groups[externalId]!, user_id: people[person.id]!, source: 'provider' })
          .onConflict((oc) => oc.doNothing())
          .execute()
  console.log('Done: people and groups')

  const session = await createSession(app.ctx, people.ada!, 'seed')
  const api = client(app, `${SESSION_COOKIE}=${session.token}`, session.csrfToken)
  const grants = (extra: Grant[]): Grant[] => [{ subject: { kind: 'user', id: people.ada! }, role: 'full' }, ...extra]

  let handbook = ''
  let projects = ''
  await step(
    api,
    'spaces',
    [
      ['POST', '/spaces'],
      ['PUT', '/spaces/:id/grants'],
    ],
    async () => {
      handbook = (await api.call<{ id: string }>('POST', '/spaces', { name: 'Handbook', icon: '📘' })).id
      await api.call('PUT', `/spaces/${handbook}/grants`, {
        grants: grants([
          { subject: { kind: 'group', id: groups.engineering! }, role: 'edit' },
          { subject: { kind: 'everyone' }, role: 'comment' },
        ]),
      })
      projects = (await api.call<{ id: string }>('POST', '/spaces', { name: 'Projects', icon: '🗂️' })).id
      await api.call('PUT', `/spaces/${projects}/grants`, {
        grants: grants([
          { subject: { kind: 'group', id: groups.engineering! }, role: 'full' },
          { subject: { kind: 'group', id: groups.readers! }, role: 'view' },
        ]),
      })
    },
  )
  if (!handbook) return finish()

  const pages: Record<string, string> = {}
  await step(api, 'nested pages with every block type', [['POST', '/pages']], async () => {
    const create = async (key: string, body: Record<string, unknown>) => {
      pages[key] = (await api.call<{ id: string }>('POST', '/pages', body)).id
    }
    await create('welcome', {
      spaceId: handbook,
      title: 'Welcome',
      icon: '👋',
      markdown: '# Welcome\n\nThis handbook explains how the team works. Start with **Getting started**.\n',
    })
    await create('guides', { spaceId: handbook, parentId: pages.welcome, title: 'Guides', icon: '🧭' })
    await create('start', {
      spaceId: handbook,
      parentId: pages.guides,
      title: 'Getting started',
      markdown: '## First day\n\n- Sign in\n- Pick a space\n- Write your first page\n',
    })
    await create('writing', {
      spaceId: handbook,
      parentId: pages.start,
      title: 'Writing pages',
      markdown: 'Keep pages short. Link related pages instead of repeating them.\n',
    })
    await create('showcase', {
      spaceId: handbook,
      parentId: pages.guides,
      title: 'Block showcase',
      icon: '🧱',
      blocks: showcase({ people, linkedPage: pages.writing! }),
    })
    await create('private', {
      spaceId: handbook,
      title: 'Hiring notes',
      icon: '🔒',
      markdown: 'Only for Ada and Ben.\n',
    })
    if (api.has('PUT', '/pages/:id/grants'))
      await api.call('PUT', `/pages/${pages.private}/grants`, {
        grants: grants([{ subject: { kind: 'user', id: people.ben! }, role: 'edit' }]),
      })
  })

  await step(
    api,
    'databases with views, and a page that shows one of them',
    [
      ['POST', '/databases'],
      ['POST', '/databases/:id/views'],
      ['POST', '/pages'],
    ],
    async () => {
      const { tasks, tasksView } = await createExampleDatabases(api, projects, people)
      await api.call('POST', '/pages', {
        spaceId: projects,
        title: 'This week',
        icon: '🗓️',
        blocks: [
          paragraph(text('The open tasks of all projects. This is the same database as '), {
            type: 'pageMention',
            props: { pageId: tasks, blockId: '' },
          }),
          { type: 'databaseView', props: { databaseId: tasks, viewId: tasksView } },
          { type: 'heading', props: { level: 2 }, content: [text('Notes')] },
          { type: 'bulletListItem', content: [text('The review of the publishing flow is on Thursday.')] },
        ],
      })
    },
  )

  await step(api, 'comments', [['POST', '/pages/:id/threads']], async () => {
    if (!pages.start) throw new Error('Pages are needed for comments')
    await api.call('POST', `/pages/${pages.start}/threads`, {
      blockId: null,
      passage: null,
      body: 'Should we add a checklist for the first week?',
    })
    if (pages.writing)
      await api.call('POST', `/pages/${pages.writing}/threads`, {
        blockId: null,
        passage: null,
        body: `Good advice. @[Ben Editor](user:${people.ben}) could you add an example?`,
      })
  })
  finish()
}

function finish() {
  if (skipped.length) console.log(`\nSkipped because the modules are not built yet:\n  ${skipped.join('\n  ')}`)
  console.log('\nSeed finished. Sign in as Ada Admin through the test provider.')
}
