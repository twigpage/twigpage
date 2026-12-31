// The checking half of the backup test. `run.sh` starts it in a container on the installation's network, once per
// step, and runs backup.sh and restore.sh between the steps. It talks to the app only through its HTTP API, as a
// signed-in person and with an access token, and prints one line per check. Exit code 1: a check failed; 2: the step
// could not be done.
//
//   fill               puts the data in and writes /work/state.json
//   backup <folder>    compares the files of a backup with what was uploaded
//   change             changes and destroys data, as after a backup
//   verify <name>      checks that the installation is exactly at the state of the backup; `--other-secrets` when the
//                      installation has another master key than the one of the backup
//   probe <name>       the installation still has what `verify <name>` added (after a refused restore, a restart)
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const APP = (process.env.APP_URL ?? '').replace(/\/+$/, '')
const WEBHOOK_URL = process.env.WEBHOOK_URL ?? ''
const WORK = '/work'
const PERSON = 'ada'
/** Large enough that the storage receives it in several parts (5 MB each). */
const LARGE_FILE_BYTES = 12 * 1024 * 1024

// ---------------------------------------------------------------------------------------------------------------------
// Results

let failures = 0
function check(what: string, ok: boolean, detail = ''): boolean {
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'}  ${what}${detail ? ` (${detail})` : ''}`)
  return ok
}
const info = (what: string) => console.log(`      ${what}`)
/** A check whose failure is an exception, for example a request that must work. */
async function attempt(what: string, run: () => Promise<unknown>): Promise<boolean> {
  try {
    const detail = await run()
    return check(what, true, typeof detail === 'string' ? detail : '')
  } catch (error) {
    return check(what, false, error instanceof Error ? error.message : String(error))
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// HTTP

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
interface Answer<T> {
  status: number
  body: T
}

class Client {
  readonly #headers: Record<string, string>
  constructor(headers: Record<string, string>) {
    this.#headers = headers
  }

  async send<T = unknown>(method: Method, path: string, body?: unknown): Promise<Answer<T>> {
    const response = await fetch(`${APP}/api/v1${path}`, {
      method,
      headers: { ...this.#headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(60_000),
    })
    const text = await response.text()
    const json = response.headers.get('content-type')?.includes('json') ? JSON.parse(text) : text
    return { status: response.status, body: json as T }
  }

  async ok<T = unknown>(method: Method, path: string, body?: unknown): Promise<T> {
    const answer = await this.send<T>(method, path, body)
    if (answer.status >= 300)
      throw new Error(`${method} ${path}: ${answer.status} ${JSON.stringify(answer.body).slice(0, 300)}`)
    return answer.body
  }

  async upload(pageId: string, name: string, bytes: Buffer, mime: string): Promise<FileInfo> {
    const form = new FormData()
    form.append('file', new Blob([new Uint8Array(bytes)], { type: mime }), name)
    const response = await fetch(`${APP}/api/v1/pages/${pageId}/files`, {
      method: 'POST',
      headers: this.#headers,
      body: form,
      signal: AbortSignal.timeout(120_000),
    })
    const text = await response.text()
    if (response.status !== 201) throw new Error(`upload of ${name}: ${response.status} ${text.slice(0, 300)}`)
    return JSON.parse(text) as FileInfo
  }

  async bytes(path: string): Promise<{ status: number; sha256: string; size: number }> {
    const response = await fetch(`${APP}/api/v1${path}`, {
      headers: this.#headers,
      signal: AbortSignal.timeout(120_000),
    })
    const bytes = Buffer.from(await response.arrayBuffer())
    return { status: response.status, sha256: sha256(bytes), size: bytes.length }
  }
}

const sha256 = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')

/** Cookies of one origin, as a browser keeps them for the sign-in. Paths are ignored: every request gets all. */
class Jar {
  readonly #cookies = new Map<string, Map<string, string>>()
  header(url: string): string {
    return [...(this.#cookies.get(new URL(url).origin) ?? new Map<string, string>())]
      .map(([name, value]) => `${name}=${value}`)
      .join('; ')
  }
  store(url: string, response: Response): void {
    const origin = new URL(url).origin
    const cookies = this.#cookies.get(origin) ?? new Map<string, string>()
    this.#cookies.set(origin, cookies)
    for (const line of response.headers.getSetCookie()) {
      const [pair = '', ...attributes] = line.split(';')
      const at = pair.indexOf('=')
      const name = pair.slice(0, at).trim()
      const value = pair.slice(at + 1).trim()
      const gone = attributes.some((a) => /^\s*max-age=0\s*$/i.test(a) || /^\s*expires=Thu, 01 Jan 1970/i.test(a))
      if (gone || value === '') cookies.delete(name)
      else cookies.set(name, value)
    }
  }
}

interface Me {
  user: { id: string; name: string }
  csrfToken: string
}

/** Signs in at the test provider the way a browser does: the app's redirect, the provider's page, its button. */
async function signIn(person = PERSON): Promise<{ api: Client; me: Me }> {
  const jar = new Jar()
  let url = `${APP}/api/v1/auth/login`
  let method: 'GET' | 'POST' = 'GET'
  let body: string | undefined
  for (let hop = 0; hop < 20; hop++) {
    const response = await fetch(url, {
      method,
      redirect: 'manual',
      headers: {
        cookie: jar.header(url),
        ...(body ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(body ? { body } : {}),
      signal: AbortSignal.timeout(30_000),
    })
    await response.arrayBuffer()
    jar.store(url, response)
    const location = response.headers.get('location')
    const path = new URL(url).pathname
    if (path === '/api/v1/auth/callback') {
      if (!location || location.includes('error=')) throw new Error(`sign-in refused: ${location ?? response.status}`)
      const cookie = jar.header(APP)
      const me = (await new Client({ cookie }).ok<Me>('GET', '/me')) as Me
      return { api: new Client({ cookie, 'x-csrf-token': me.csrfToken }), me }
    }
    if (location && response.status >= 300 && response.status < 400) {
      url = new URL(location, url).href
      method = 'GET'
      body = undefined
      continue
    }
    if (response.status === 200 && /^\/interaction\/[\w-]+$/.test(path)) {
      url = `${url}/login`
      method = 'POST'
      body = new URLSearchParams({ account: person }).toString()
      continue
    }
    throw new Error(`sign-in stopped at ${method} ${path}: ${response.status}`)
  }
  throw new Error('sign-in: too many redirects')
}

async function ready(ms = 120_000): Promise<void> {
  const end = Date.now() + ms
  for (;;) {
    const status = await fetch(`${APP}/readyz`, { signal: AbortSignal.timeout(5000) }).then(
      async (response) => {
        await response.text()
        return response.status
      },
      () => 0,
    )
    if (status === 200) return
    if (Date.now() > end) throw new Error(`${APP}/readyz did not answer 200 within ${ms / 1000} s (last: ${status})`)
    await sleep(500)
  }
}

/** Receives webhooks while a step runs. */
async function receiver(): Promise<{ events: Received[]; close(): Promise<void> }> {
  const events: Received[] = []
  const server = createServer((request, response) => {
    let text = ''
    request.on('data', (chunk) => {
      text += chunk
    })
    request.on('end', () => {
      try {
        events.push({
          body: JSON.parse(text) as WebhookBody,
          text,
          signature: String(request.headers['x-twigpage-signature']),
        })
      } catch {}
      response.writeHead(204).end()
    })
  })
  const port = Number(new URL(WEBHOOK_URL).port)
  await new Promise<void>((resolve) => server.listen(port, '0.0.0.0', resolve))
  info(`receiving webhooks on port ${(server.address() as AddressInfo).port}`)
  return {
    events,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

interface WebhookBody {
  event: string
  page?: { id: string }
}
interface Received {
  body: WebhookBody
  text: string
  signature: string
}

async function waitFor<T>(ms: number, probe: () => T | undefined | Promise<T | undefined>): Promise<T | undefined> {
  const end = Date.now() + ms
  for (;;) {
    const found = await probe()
    if (found !== undefined || Date.now() > end) return found
    await sleep(500)
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// What the test writes, and what it expects back

interface FileInfo {
  id: string
  name: string
  sizeBytes: number
  ref: string
}
interface Property {
  id: string
  name: string
  type: string
  config: { options?: { id: string; name: string }[] }
}
interface Database {
  id: string
  title: string
  properties: Property[]
}
interface Row {
  id: string
  title: string
  properties: Record<string, unknown>
}
interface WikiPage {
  id: string
  title: string
  parentId: string | null
  databaseId: string | null
  deletedAt: string | null
}

interface PageState {
  id: string
  title: string
  parentId: string | null
  /** A sentence of its content, with a word nobody else uses. */
  text: string
}
interface FileState {
  id: string
  pageId: string
  name: string
  size: number
  sha256: string
}
interface State {
  userId: string
  token: string
  spaceId: string
  pages: Record<string, PageState>
  files: FileState[]
  database: { id: string; title: string; properties: { id: string; name: string; type: string }[]; rows: Row[] }
  comment: { pageId: string; threadId: string; body: string }
  version: { pageId: string; id: string; name: string; text: string }
  searchWord: string
  webhook: { id: string; secret: string }
}
interface Changes {
  edited: { pageId: string; text: string }
  purged: string
  extraFile: FileState
  deletedRow: string
  changedRow: { id: string; propertyId: string; value: number }
}

const read = <T>(name: string): T => JSON.parse(readFileSync(join(WORK, name), 'utf8')) as T
const write = (name: string, value: unknown) => writeFileSync(join(WORK, name), `${JSON.stringify(value, null, 2)}\n`)

/** A word of letters only, so that search sees it as one word. */
const word = (prefix: string) =>
  `${prefix}${[...randomBytes(8)].map((b) => String.fromCharCode(97 + (b % 26))).join('')}`

const tokenClient = (state: State) => new Client({ authorization: `Bearer ${state.token}` })

// ---------------------------------------------------------------------------------------------------------------------
// Steps

async function fill(): Promise<void> {
  await ready()
  const hooks = await receiver()
  try {
    const { api, me } = await signIn()
    const { token } = await api.ok<{ token: string }>('POST', '/me/tokens', {
      name: 'Backup test',
      scope: 'write',
      expiresInDays: 2,
    })
    const space = await api.ok<{ id: string }>('POST', '/spaces', { name: 'Backup test' })
    const pages: Record<string, PageState> = {}
    const searchWord = word('quillon')
    const page = async (key: string, title: string, parent: string | null, extra = '') => {
      const text = `${title} holds the marker ${word('mark')}.${extra}`
      const created = await api.ok<WikiPage>('POST', '/pages', {
        spaceId: space.id,
        parentId: parent ? pages[parent]!.id : null,
        title,
        markdown: `# ${title}\n\n${text}\n`,
      })
      pages[key] = { id: created.id, title, parentId: created.parentId, text }
    }
    await page('handbook', 'Handbook', null)
    await page('setup', 'Setup', 'handbook', ` Search for ${searchWord} finds this page.`)
    await page('details', 'Setup details', 'setup')
    await page('policies', 'Policies', 'handbook')
    await page('doomed', 'Page that is deleted for good', 'handbook')
    await page('attachments', 'Attachments', null)

    const client = new Client({ authorization: `Bearer ${token}` })
    const files: FileState[] = []
    const upload = async (name: string, bytes: Buffer, mime: string) => {
      const file = await client.upload(pages.attachments!.id, name, bytes, mime)
      files.push({ id: file.id, pageId: pages.attachments!.id, name, size: bytes.length, sha256: sha256(bytes) })
      return file
    }
    const small = await upload('notes.txt', Buffer.from(`Known bytes of a small file ${word('file')}\n`), 'text/plain')
    const large = await upload('large.bin', randomBytes(LARGE_FILE_BYTES), 'application/octet-stream')
    await client.ok('POST', `/pages/${pages.attachments!.id}/edits`, {
      operations: [{ op: 'append', markdown: `[notes.txt](${small.ref})\n\n[large.bin](${large.ref})` }],
    })

    const option = (name: string) => ({ id: `opt${name.toLowerCase()}`, name, color: 'blue' })
    const database = await api.ok<Database>('POST', '/databases', {
      spaceId: space.id,
      parentId: null,
      title: 'Tasks',
      properties: [
        { name: 'Notes', type: 'text', config: {} },
        { name: 'Points', type: 'number', config: {} },
        { name: 'Priority', type: 'select', config: { options: ['High', 'Low'].map(option) } },
        { name: 'Done', type: 'checkbox', config: {} },
      ],
    })
    const prop = (name: string) => database.properties.find((p) => p.name === name)!
    const priority = (name: string) => prop('Priority').config.options!.find((o) => o.name === name)!.id
    for (const [title, notes, points, level, done] of [
      ['Write the guide', 'First draft', 3, 'High', false],
      ['Review the guide', 'After the draft', 5, 'Low', true],
      ['Publish the guide', 'Last', 8, 'High', false],
    ] as const)
      await api.ok('POST', '/pages', {
        spaceId: space.id,
        parentId: database.id,
        title,
        properties: {
          set: {
            [prop('Notes').id]: notes,
            [prop('Points').id]: points,
            [prop('Priority').id]: priority(level),
            [prop('Done').id]: done,
          },
        },
      })
    const { rows } = await api.ok<{ rows: Row[] }>('POST', `/databases/${database.id}/query`, { limit: 100 })

    const commentBody = `A comment that must survive ${word('note')}`
    const thread = await api.ok<{ id: string }>('POST', `/pages/${pages.policies!.id}/threads`, { body: commentBody })
    const version = await api.ok<{ id: string; name: string }>('POST', `/pages/${pages.policies!.id}/versions`, {
      name: 'Before the backup',
    })
    const webhook = await api.ok<{ id: string; secret: string }>('POST', '/webhooks', {
      name: 'Backup test',
      url: WEBHOOK_URL,
      events: ['page.created', 'page.content_changed'],
      scopeId: null,
    })

    // The search index is written after the change: wait until the word is found, so that the backup has it.
    const found = await waitFor(60_000, async () => {
      const result = await api.ok<{ hits: { page: { id: string } }[] }>('GET', `/search?q=${searchWord}`)
      return result.hits.some((hit) => hit.page.id === pages.setup!.id) ? true : undefined
    })
    if (!found) throw new Error(`search does not find ${searchWord} before the backup`)

    const state: State = {
      userId: me.user.id,
      token,
      spaceId: space.id,
      pages,
      files,
      database: {
        id: database.id,
        title: database.title,
        properties: database.properties.map(({ id, name, type }) => ({ id, name, type })),
        rows: rows.map(({ id, title, properties }) => ({ id, title, properties })),
      },
      comment: { pageId: pages.policies!.id, threadId: thread.id, body: commentBody },
      version: { pageId: pages.policies!.id, id: version.id, name: version.name, text: pages.policies!.text },
      searchWord,
      webhook,
    }
    write('state.json', state)
    check(
      'data put in through the API',
      true,
      `${Object.keys(pages).length} pages, ${files.length} files (${LARGE_FILE_BYTES / 1024 / 1024} MB the largest), ` +
        `a database with ${rows.length} rows, a comment, a version, a webhook`,
    )
  } finally {
    await hooks.close()
  }
}

/** The uploaded files are in the backup with the bytes that were uploaded. */
async function backupFiles(folder: string): Promise<void> {
  const state = read<State>('state.json')
  const wrong: string[] = []
  for (const file of state.files) {
    let hash = ''
    try {
      hash = sha256(readFileSync(join(folder, 'files', 'files', file.id)))
    } catch {}
    if (hash !== file.sha256) wrong.push(`${file.name}: ${hash ? 'other bytes' : 'missing'}`)
  }
  check('the backup holds every uploaded file with its bytes', wrong.length === 0, wrong.join(', '))
}

async function change(): Promise<void> {
  await ready()
  const state = read<State>('state.json')
  const hooks = await receiver()
  try {
    const { api } = await signIn()
    const token = tokenClient(state)
    const edited = { pageId: state.pages.setup!.id, text: `Edited after the backup ${word('later')}` }
    await token.ok('POST', `/pages/${edited.pageId}/edits`, { operations: [{ op: 'append', markdown: edited.text }] })
    const purged = state.pages.doomed!.id
    await api.ok('DELETE', `/pages/${purged}`)
    await api.ok('DELETE', `/pages/${purged}/permanently`)
    const bytes = Buffer.from(`Uploaded after the backup ${word('extra')}\n`)
    const file = await token.upload(state.pages.attachments!.id, 'later.txt', bytes, 'text/plain')
    const extraFile = {
      id: file.id,
      pageId: state.pages.attachments!.id,
      name: 'later.txt',
      size: bytes.length,
      sha256: sha256(bytes),
    }
    const deletedRow = state.database.rows[0]!.id
    await api.ok('DELETE', `/pages/${deletedRow}`)
    const points = state.database.properties.find((p) => p.name === 'Points')!
    const changedRow = { id: state.database.rows[1]!.id, propertyId: points.id, value: 999 }
    await api.ok('PATCH', `/pages/${changedRow.id}/properties`, { set: { [points.id]: changedRow.value } })

    // The changes must have happened, or the checks after the restore would prove nothing.
    const content = await token.ok<{ markdown: string }>('GET', `/pages/${edited.pageId}/content`)
    const gone = await api.send('GET', `/pages/${purged}`)
    const row = await api.ok<WikiPage>('GET', `/pages/${deletedRow}`)
    if (!content.markdown.includes(edited.text) || gone.status !== 404 || !row.deletedAt)
      throw new Error('the changes after the backup did not take effect')
    const changes: Changes = { edited, purged, extraFile, deletedRow, changedRow }
    write('changes.json', changes)
    check('data changed and destroyed after the backup', true, 'an edit, a page deleted for good, a new file, a row')
  } finally {
    await hooks.close()
  }
}

async function verify(name: string, otherSecrets: boolean): Promise<void> {
  const state = read<State>('state.json')
  const changes = read<Changes>('changes.json')
  const hooks = await receiver()
  try {
    const up = await attempt(`${name}: the app is healthy and ready`, async () => {
      await ready(90_000)
      const health = await fetch(`${APP}/healthz`)
      if (health.status !== 200) throw new Error(`/healthz ${health.status}`)
    })
    // Every other check would fail the same way.
    if (!up) return
    const token = tokenClient(state)
    await attempt(`${name}: the access token from before the backup works`, async () => {
      const me = await token.ok<Me>('GET', '/me')
      if (me.user.id !== state.userId) throw new Error('another person')
    })
    let api = token
    await attempt(`${name}: the same person signs in`, async () => {
      const session = await signIn()
      if (session.me.user.id !== state.userId) throw new Error(`another account: ${session.me.user.id}`)
      api = session.api
    })

    for (const [key, page] of Object.entries(state.pages)) {
      await attempt(`${name}: page "${page.title}" has its place and content`, async () => {
        const found = await api.ok<WikiPage>('GET', `/pages/${page.id}`)
        const { markdown } = await api.ok<{ markdown: string }>('GET', `/pages/${page.id}/content`)
        if (found.title !== page.title || found.parentId !== page.parentId || found.deletedAt)
          throw new Error(`title, parent or trash differ: ${JSON.stringify(found).slice(0, 200)}`)
        if (!markdown.includes(page.text)) throw new Error('content differs')
        if (key === 'setup' && markdown.includes(changes.edited.text)) throw new Error('the later edit is still there')
        if (key === 'doomed') return 'deleted for good after the backup, back again'
        if (key === 'setup') return 'the edit after the backup is gone'
      })
    }

    for (const file of state.files)
      await attempt(`${name}: file ${file.name} downloads with the same bytes`, async () => {
        const got = await api.bytes(`/files/${file.id}`)
        if (got.status !== 200) throw new Error(`status ${got.status}`)
        if (got.sha256 !== file.sha256) throw new Error(`other bytes: ${got.size} instead of ${file.size}`)
        return `${got.size} bytes`
      })
    await attempt(`${name}: the file uploaded after the backup is unknown`, async () => {
      const got = await api.send('GET', `/files/${changes.extraFile.id}`)
      if (got.status !== 404) throw new Error(`status ${got.status}`)
      const list = await api.ok<FileInfo[]>('GET', `/pages/${changes.extraFile.pageId}/files`).catch(() => null)
      if (list?.some((f) => f.id === changes.extraFile.id)) throw new Error('the page still lists it')
    })

    await attempt(`${name}: database properties and rows match`, async () => {
      const database = await api.ok<Database>('GET', `/databases/${state.database.id}`)
      const properties = database.properties.map(({ id, name, type }) => ({ id, name, type }))
      if (JSON.stringify(properties) !== JSON.stringify(state.database.properties))
        throw new Error(`properties differ: ${JSON.stringify(properties).slice(0, 200)}`)
      const { rows } = await api.ok<{ rows: Row[] }>('POST', `/databases/${state.database.id}/query`, { limit: 100 })
      const now = rows.map(({ id, title, properties }) => ({ id, title, properties }))
      const sorted = (list: Row[]) => JSON.stringify([...list].sort((a, b) => a.id.localeCompare(b.id)))
      if (sorted(now) !== sorted(state.database.rows)) throw new Error(`rows differ: ${sorted(now).slice(0, 300)}`)
      return `${rows.length} rows; the deleted row is back, the changed value is the old one`
    })

    await attempt(`${name}: the comment is there`, async () => {
      const threads = await api.ok<{ id: string; comments: { body: string | null }[] }[]>(
        'GET',
        `/pages/${state.comment.pageId}/threads`,
      )
      const thread = threads.find((t) => t.id === state.comment.threadId)
      if (thread?.comments[0]?.body !== state.comment.body) throw new Error('missing or changed')
    })
    await attempt(`${name}: the saved version is there with its content`, async () => {
      const { items } = await api.ok<{ items: { id: string; name: string | null }[] }>(
        'GET',
        `/pages/${state.version.pageId}/versions?limit=100`,
      )
      const version = items.find((v) => v.id === state.version.id)
      if (version?.name !== state.version.name) throw new Error('missing or renamed')
      const { markdown } = await api.ok<{ markdown: string }>('GET', `/versions/${version.id}/content`)
      if (!markdown.includes(state.version.text)) throw new Error('content differs')
    })
    await attempt(`${name}: search finds a word of a restored page`, async () => {
      const result = await api.ok<{ hits: { page: { id: string } }[] }>('GET', `/search?q=${state.searchWord}`)
      if (!result.hits.some((hit) => hit.page.id === state.pages.setup!.id)) throw new Error('not found')
    })

    // Live editing: an edit of a restored page goes through the document worker and is stored. `probe` reads it again
    // after a restart of the app.
    const sentinel = { text: `Edited after the restore ${word('live')}`, page: '' }
    await attempt(`${name}: an edit of a restored page is saved and read back`, async () => {
      await token.ok('POST', `/pages/${state.pages.policies!.id}/edits`, {
        operations: [{ op: 'append', markdown: sentinel.text }],
      })
      const { markdown } = await token.ok<{ markdown: string }>('GET', `/pages/${state.pages.policies!.id}/content`)
      if (!markdown.includes(sentinel.text)) throw new Error('not in the content')
    })

    // Events after the restore: a new page must still reach the webhook (the outbox and its cursors).
    const createAndHear = async (ms: number) => {
      const created = await token.ok<WikiPage>('POST', '/pages', {
        spaceId: state.spaceId,
        title: `Created after the restore ${word('new')}`,
      })
      sentinel.page = created.id
      return waitFor(ms, () =>
        hooks.events.find((e) => e.body.event === 'page.created' && e.body.page?.id === created.id),
      )
    }
    const signedWith = (event: Received, secret: string) => {
      const [t, v1] = event.signature.split(',').map((part) => part.split('=')[1])
      return v1 === createHmac('sha256', secret).update(`${t}.${event.text}`).digest('hex')
    }
    if (!otherSecrets)
      await attempt(`${name}: a change after the restore produces its webhook`, async () => {
        const event = await createAndHear(60_000)
        if (!event) throw new Error('no page.created within 60 s')
        if (!signedWith(event, state.webhook.secret)) throw new Error('the signature does not fit the old secret')
        return 'signed with the secret from before the backup'
      })
    else {
      await attempt(`${name}: webhooks are not sent, as the master key is another`, async () => {
        if (await createAndHear(30_000)) throw new Error('delivered although its secret cannot be decrypted')
        const deliveries = await api
          .ok<{ items: { status: string }[] }>('GET', `/webhooks/${state.webhook.id}/deliveries`)
          .catch(() => null)
        return `deliveries: ${deliveries?.items.map((d) => d.status).join(', ') ?? 'unknown'}`
      })
      await attempt(`${name}: with a new secret the webhook is sent again`, async () => {
        const { secret } = await api.ok<{ secret: string }>('POST', `/webhooks/${state.webhook.id}/secret`)
        const event = await createAndHear(60_000)
        if (!event) throw new Error('no page.created within 60 s')
        if (!signedWith(event, secret)) throw new Error('the signature does not fit the new secret')
      })
    }
    write(`after-${name}.json`, sentinel)
  } finally {
    await hooks.close()
  }
}

async function probe(name: string): Promise<void> {
  const state = read<State>('state.json')
  const sentinel = read<{ text: string; page: string }>(`after-${name}.json`)
  if (!(await attempt(`${name}: the app is ready`, () => ready(90_000)))) return
  const token = tokenClient(state)
  await attempt(`${name}: what was written after the restore is still there`, async () => {
    const { markdown } = await token.ok<{ markdown: string }>('GET', `/pages/${state.pages.policies!.id}/content`)
    if (!markdown.includes(sentinel.text)) throw new Error('the edit after the restore is missing')
    if (sentinel.page) {
      const page = await token.send('GET', `/pages/${sentinel.page}`)
      if (page.status !== 200) throw new Error(`the page created after the restore: ${page.status}`)
    }
  })
}

// ---------------------------------------------------------------------------------------------------------------------

const [step, argument, flag] = process.argv.slice(2)
try {
  if (!APP) throw new Error('APP_URL is not set')
  if (step === 'fill') await fill()
  else if (step === 'backup' && argument) await backupFiles(argument)
  else if (step === 'change') await change()
  else if (step === 'verify' && argument) await verify(argument, flag === '--other-secrets')
  else if (step === 'probe' && argument) await probe(argument)
  else throw new Error(`unknown step: ${process.argv.slice(2).join(' ')}`)
} catch (error) {
  check(`step ${step}`, false, error instanceof Error ? error.message : String(error))
  process.exit(2)
}
process.exit(failures ? 1 : 0)
