import type { APIRequestContext, Page } from '@playwright/test'
import { expect, type SignedIn } from '../../support/fixtures.ts'

/** Calls the API like `Api.call`, also with a CSV body for the import. */
export async function call<T>(
  who: Pick<SignedIn, 'context'>,
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  contentType?: string,
): Promise<T> {
  const request: APIRequestContext = who.context.request
  const me = await (await request.get('/api/v1/me')).json()
  const response = await request.fetch(`/api/v1${path}`, {
    method,
    headers: {
      ...(method === 'GET' ? {} : { 'x-csrf-token': me.csrfToken }),
      ...(contentType ? { 'content-type': contentType } : {}),
    },
    data: body,
    // Imports of many rows take a while on a busy machine.
    timeout: 180_000,
  })
  if (!response.ok()) throw new Error(`${method} ${path}: ${response.status()} ${await response.text()}`)
  return (response.status() === 204 ? undefined : await response.json()) as T
}

export interface Prop {
  id: string
  name: string
  type: string
  config: { options?: { id: string; name: string; color: string; group?: string }[] }
}
export interface Db {
  id: string
  title: string
  properties: Prop[]
  views: { id: string; name: string; type: string; config: Record<string, unknown> }[]
}

const opt = (name: string, color: string, group?: string) => ({
  id: Math.random().toString(36).slice(2, 10),
  name,
  color,
  ...(group ? { group } : {}),
})

/** The properties most tests work with: one of most kinds. */
export function standardProperties() {
  return [
    {
      name: 'Status',
      type: 'status',
      config: {
        options: [
          opt('Not started', 'gray', 'todo'),
          opt('In progress', 'blue', 'in_progress'),
          opt('Done', 'green', 'done'),
        ],
        defaultOptionId: null,
      },
    },
    {
      name: 'Priority',
      type: 'select',
      config: { options: [opt('High', 'red'), opt('Medium', 'yellow'), opt('Low', 'gray')] },
    },
    {
      name: 'Tags',
      type: 'multi_select',
      config: { options: [opt('Frontend', 'blue'), opt('Backend', 'purple'), opt('Docs', 'green')] },
    },
    { name: 'Owner', type: 'person', config: { single: false, notify: false } },
    { name: 'Due', type: 'date', config: { withTime: false, withEnd: true } },
    { name: 'Estimate', type: 'number', config: { format: 'plain', decimals: null } },
    { name: 'Done', type: 'checkbox', config: {} },
    { name: 'Link', type: 'url', config: {} },
    { name: 'Notes', type: 'text', config: {} },
  ]
}

/** A database with the standard properties, every one shown in its first table view. */
export async function createDatabase(
  who: Pick<SignedIn, 'context'>,
  spaceId: string,
  title: string,
  properties: unknown[] = standardProperties(),
  parentId: string | null = null,
): Promise<Db> {
  // The server shows every property in the first table view by itself.
  return call<Db>(who, 'POST', '/databases', { spaceId, parentId, title, properties })
}

export const prop = (db: Db, name: string): Prop => {
  const found = db.properties.find((p) => p.name === name)
  if (!found) throw new Error(`No property ${name}`)
  return found
}
export const option = (db: Db, propName: string, name: string): string => {
  const found = prop(db, propName).config.options?.find((o) => o.name === name)
  if (!found) throw new Error(`No option ${name} in ${propName}`)
  return found.id
}

/** Adds a row with values, given as `{ propertyName: value }` in stored form. */
export async function addRow(
  who: Pick<SignedIn, 'context'>,
  spaceId: string,
  db: Db,
  title: string,
  values: Record<string, unknown> = {},
): Promise<{ id: string }> {
  const set = Object.fromEntries(Object.entries(values).map(([name, value]) => [prop(db, name).id, value]))
  return call(who, 'POST', '/pages', { spaceId, parentId: db.id, title, properties: { set } })
}

/** Imports rows from CSV text: the quick way to fill a large database. */
export function importCsv(who: Pick<SignedIn, 'context'>, db: Db, csv: string) {
  return call<{ created: number }>(who, 'POST', `/databases/${db.id}/import`, csv, 'text/csv')
}

export async function openDatabase(page: Page, db: Db, viewId?: string) {
  await page.goto(`/p/${db.id}${viewId ? `?view=${viewId}` : ''}`)
  await expect(page.getByTestId('database')).toBeVisible()
}

const exact = (text: string) => new RegExp(`^${text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`)

/** A table row by its exact title. */
export function rowOf(page: Page, title: string) {
  return page.getByTestId('row').filter({ has: page.locator('.tp-cell-title-text', { hasText: exact(title) }) })
}

/** A table cell by row title and the column's position (0 is the title). */
export function cellAt(page: Page, rowTitle: string, col: number) {
  return rowOf(page, rowTitle).locator(`[data-col="${col}"]`)
}

/** Opens a row of the table in the panel, through the button that appears on its title. */
export async function openRowOf(page: Page, title: string) {
  await cellAt(page, title, 0).hover()
  await rowOf(page, title).getByTestId('open-row').click()
  await expect(page.getByTestId('peek-content')).toBeVisible()
}
