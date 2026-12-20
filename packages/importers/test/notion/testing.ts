import type { Page, PropertyValueObject } from '../../src/notion/types.ts'
import { sid, TOKEN } from './fake-api.ts'
import { buildWorkspace, IDS, rt, USERS, type WorkspaceOptions } from './workspace.ts'

/**
 * The fake source behind a neutral interface, for tests of the server: they use it through the package export
 * `testing/<source>` and so never name the product. Everything in it is invented.
 */
export interface FakeSource {
  /** Address of the fake API on 127.0.0.1. */
  url: string
  token: string
  /** Email of a person in the source who has an account here in the tests. */
  knownEmail: string
  /** Source ids of fixtures the tests look at. */
  ids: {
    /** A page with every kind of block. */
    richPage: string
    /** A page that only the content of another page shows. */
    hiddenPage: string
    /** A page changed by `changePage`. */
    plainPage: string
    /** A database with relations, rollups, formulas and templates. */
    database: string
    /** Rows of that database, by number from 1. */
    row: (n: number) => string
    /** The other database of a two-way relation. */
    relatedDatabase: string
    /** A page with many blocks, only with `bigPage`. */
    bigPage: string
  }
  /** Number of requests the fake has answered. */
  requests(): number
  /** Appends a paragraph to a page, as a person in the source would. */
  changePage(sourceId: string, text: string): void
  /** Changes the number of the row's estimate property. */
  changeRowNumber(sourceId: string, value: number): void
  /** Adds a page below a page of the source and returns its source id. Title and text are taken as they are. */
  addPage(parentSourceId: string, title: string, text: string): string
  /** Adds a row to the database, a copy of row 3, and returns its source id. */
  addRow(): string
  /** Lets requests whose `METHOD path` matches fail with the status, `times` times. */
  fail(match: RegExp, status: number, times?: number): void
  close(): Promise<void>
}

export interface FakeSourceOptions {
  /** Rows of the database. */
  rows?: number
  bigPage?: number
  /** Extra plain properties of the database. */
  databaseExtras?: number
  /** A page with this many child pages, which share this many small images. */
  gallery?: { pages: number; images: number }
}

export async function startFakeSource(options: FakeSourceOptions = {}): Promise<FakeSource> {
  const workspace: WorkspaceOptions = {
    ...(options.rows ? { tasks: options.rows } : {}),
    ...(options.bigPage ? { bigPage: options.bigPage } : {}),
    ...(options.databaseExtras ? { taskExtras: options.databaseExtras } : {}),
    ...(options.gallery ? { gallery: options.gallery } : {}),
  }
  const api = buildWorkspace(workspace)
  const url = await api.listen()
  return {
    url,
    token: TOKEN,
    knownEmail: USERS.alice.person.email,
    ids: {
      richPage: IDS.handbook,
      hiddenPage: IDS.hidden,
      plainPage: IDS.guide,
      database: IDS.tasks,
      row: (n) => sid(`row:task:${n}`),
      relatedDatabase: IDS.projects,
      bigPage: IDS.big,
    },
    requests: () => api.log.length,
    changePage(sourceId, text) {
      api.content.get(sourceId)!.push({
        object: 'block',
        id: sid(`block:${sourceId}:${text}`),
        type: 'paragraph',
        paragraph: { rich_text: rt(text), color: 'default' },
        has_children: false,
      })
      api.touch(sourceId)
    },
    changeRowNumber(sourceId, value) {
      const row = api.pages.get(sourceId)!
      ;(row.properties['Estimate'] as PropertyValueObject)['number'] = value
      api.touch(sourceId)
    },
    addPage(parentSourceId, title, text) {
      const id = sid(`page:added:${title}`)
      const at = api.tick()
      api.pages.set(id, {
        object: 'page',
        id,
        created_time: at,
        last_edited_time: at,
        created_by: { object: 'user', id: USERS.alice.id },
        last_edited_by: { object: 'user', id: USERS.alice.id },
        icon: null,
        cover: null,
        parent: { type: 'page_id', page_id: parentSourceId },
        in_trash: false,
        properties: { title: { id: 'title', type: 'title', title: rt(title) } },
        url: `https://example.com/${id}`,
      } satisfies Page)
      api.content.set(id, [
        {
          object: 'block',
          id: sid(`block:${id}:text`),
          type: 'paragraph',
          paragraph: { rich_text: rt(text), color: 'default' },
          has_children: false,
        },
      ])
      api.touch(parentSourceId)
      return id
    },
    addRow() {
      const id = sid(`row:task:added:${api.pages.size}`)
      api.pages.set(id, { ...structuredClone(api.pages.get(sid('row:task:3'))!), id, last_edited_time: api.tick() })
      api.content.set(id, [])
      return id
    },
    fail: (match, status, times = 1) => api.fail(match, status, times),
    close: () => api.close(),
  }
}
