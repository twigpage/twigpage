import type { CommentThread, Database, Page, Property } from '@twigpage/schema/api'
import { imageBlock, png, upload } from '../files/support.ts'
import type { TestUser } from '../harness.ts'
import { full, type TreeTest } from './helpers.ts'

const text = (value: string) => ({ type: 'text', text: value, styles: {} })

export interface World {
  spaceId: string
  name: string
  /** A word that is in every text of the space: titles, content, comments, names of properties, files and views. */
  word: string
  /** Everything inside the space that has an address of its own. */
  ids: Record<'page' | 'below' | 'secret' | 'trashed' | 'database' | 'row' | 'template', string> &
    Record<'file' | 'ownFile' | 'thread' | 'comment' | 'view' | 'version', string>
  fileName: string
  /** In another space: a page that links to `page` and shows `file` of it, and a database with a relation to `database`. */
  linking: Page
  other: Database
  otherRow: string
  relation: string
}

let count = 0

/** A space of `t.owner` with one of everything. `reader` sees all of it but the page `secret`. */
export async function worldOf(t: TreeTest, reader: TestUser): Promise<World> {
  const n = ++count
  const word = `quagga${'abcdefghij'[n]}`
  const name = `Harbour ${n}`
  const { owner } = t
  const spaceId = await t.app.space({ [owner.id]: 'full', [reader.id]: 'view' }, name)
  const create = (title: string, parentId: string | null, blocks: unknown[] = [], space = spaceId) =>
    owner.ok<Page>('POST', '/pages', { spaceId: space, parentId, title, blocks })
  const page = await create(`Top ${word}`, null, [{ type: 'paragraph', content: [text(`Content ${word}`)] }])
  const newFile = async (body: Buffer) => {
    const reply = await upload(t.app, owner, page.id, { name: `${word}.png`, type: 'image/png', body })
    return (reply.body as { id: string }).id
  }
  const [file, ownFile] = [await newFile(png(5, 5)), await newFile(png(6, 6))]
  const blocks = [imageBlock(file), imageBlock(ownFile)]
  await owner.ok('POST', `/pages/${page.id}/edits`, { operations: [{ op: 'append', blocks }] })
  const below = await create(`Below ${word}`, page.id)
  const secret = await create(`Secret ${word}`, page.id)
  await owner.ok('PUT', `/pages/${secret.id}/grants`, { grants: [full(owner.id)] })
  const trashed = await create(`Trashed ${word}`, page.id)
  await owner.ok('DELETE', `/pages/${trashed.id}`)

  const database = await owner.ok<Database>('POST', '/databases', {
    spaceId,
    parentId: page.id,
    title: `Database ${word}`,
    properties: [{ name: `Text ${word}`, type: 'text', config: {} }],
  })
  const property = database.properties.find((one) => one.name === `Text ${word}`)!
  const row = await owner.ok<Page>('POST', '/pages', {
    spaceId,
    parentId: database.id,
    title: `Row ${word}`,
    properties: { set: { [property.id]: `Value ${word}` } },
  })
  const template = await owner.ok<{ id: string }>('POST', `/databases/${database.id}/templates`, {
    title: `Template ${word}`,
  })
  const view = await owner.ok<{ id: string }>('POST', `/databases/${database.id}/views`, {
    name: `View ${word}`,
    type: 'table',
  })

  const thread = await owner.ok<CommentThread>('POST', `/pages/${page.id}/threads`, {
    body: `Comment ${word} for @[Reader](user:${reader.id})`,
  })
  const version = await owner.ok<{ id: string }>('POST', `/pages/${page.id}/versions`, { name: `Version ${word}` })
  await owner.ok('PUT', `/pages/${page.id}/verification`, {
    ownerId: owner.id,
    verified: true,
    expiresInDays: 30,
  })
  for (const user of [owner, reader]) {
    await user.ok('PUT', `/me/favorites/${page.id}`, {})
    await user.ok('PUT', `/pages/${below.id}/watch`)
    await user.ok('POST', `/pages/${page.id}/visit`)
  }

  const outside = await t.app.space({ [owner.id]: 'full', [reader.id]: 'view' }, 'Elsewhere')
  const linking = await create(
    'Links to it',
    null,
    [
      { type: 'paragraph', content: [{ type: 'pageMention', props: { pageId: page.id } }] },
      { type: 'paragraph', content: [{ type: 'pageMention', props: { pageId: row.id } }] },
      imageBlock(file),
    ],
    outside,
  )
  const other = await owner.ok<Database>('POST', '/databases', {
    spaceId: outside,
    parentId: null,
    title: 'Outside',
    properties: [],
  })
  const relation = await owner.ok<Property>('POST', `/databases/${other.id}/properties`, {
    name: 'Related',
    type: 'relation',
    config: { databaseId: database.id },
  })
  const otherRow = await owner.ok<Page>('POST', '/pages', {
    spaceId: outside,
    parentId: other.id,
    title: 'Row outside',
    properties: { set: { [relation.id]: [row.id] } },
  })
  await t.app.settle()
  return {
    spaceId,
    name,
    word,
    ids: {
      page: page.id,
      below: below.id,
      secret: secret.id,
      trashed: trashed.id,
      database: database.id,
      row: row.id,
      template: template.id,
      file,
      ownFile,
      thread: thread.id,
      comment: thread.comments[0]!.id,
      view: view.id,
      version: version.id,
    },
    fileName: `${word}.png`,
    linking,
    other,
    otherRow: otherRow.id,
    relation: relation.id,
  }
}
