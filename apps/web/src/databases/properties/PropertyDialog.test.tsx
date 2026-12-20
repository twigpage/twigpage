import { fireEvent, render, screen } from '@testing-library/react'
import type { Database, Property } from '@twigpage/schema/api'
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'
import { browserFeatures, cleanScreen, fakeServer, STALE, screenParts, settled } from '../../../test/dialogs.tsx'
import { DatabaseContext } from '../context.tsx'
import { dbKeys } from '../data.ts'
import { PropertyDialog, type PropertyDialogTarget } from './PropertyDialog.tsx'

const DB = '00000000-0000-7000-8000-000000000001'
const SPACE = '00000000-0000-7000-8000-000000000002'
const status: Property = { id: 'status1', name: 'Status', description: null, internal: false, type: 'text', config: {} }
const database = (...properties: Property[]): Database => ({
  id: DB,
  title: 'Tasks',
  icon: null,
  properties,
  views: [],
  defaultTemplateId: null,
  templates: [],
})

beforeAll(browserFeatures)
afterEach(cleanScreen)

/** What the server has. */
let stored: Database
let server: ReturnType<typeof fakeServer>
let parts: ReturnType<typeof screenParts>
beforeEach(() => {
  stored = database(status)
  server = fakeServer((method) => (method === 'GET' ? stored : undefined))
  parts = screenParts()
  parts.client.setQueryData(dbKeys.database(DB), stored)
})

/** The dialog in a database. `shown(false)` closes it. */
async function open(target: PropertyDialogTarget) {
  const env = { database: stored, spaceId: SPACE, canEdit: true, me: SPACE, compact: false, openRow: () => {} }
  const ui = (on: boolean) => (
    <parts.Screen>
      <DatabaseContext value={env}>
        <PropertyDialog target={on ? target : null} onClose={() => {}} />
      </DatabaseContext>
    </parts.Screen>
  )
  const { rerender } = render(ui(true))
  await settled(() => {})
  return { shown: (on: boolean) => rerender(ui(on)) }
}

const field = (testId: string) => screen.getByTestId(testId) as HTMLInputElement
const description = () => screen.getByLabelText('Description') as HTMLTextAreaElement
const type = (input: HTMLElement, value: string) => fireEvent.change(input, { target: { value } })
const save = () => fireEvent.click(screen.getByTestId('property-save'))

it('tells about a refused change also when the dialog is closed by then, with the typed name', async () => {
  const { shown } = await open({ mode: 'edit', prop: status })
  type(field('property-name'), 'State of the task')
  save()
  const change = await server.change('PATCH')
  shown(false)
  stored = database({ ...status, description: 'Set by somebody else' })
  await change.answer(409, STALE)
  expect(await screen.findByText('The change was not saved')).toBeTruthy()
  expect(screen.getByTestId('lost-text').textContent).toContain('State of the task')
})

it('keeps what is typed while a refused change is on its way', async () => {
  await open({ mode: 'edit', prop: status })
  type(description(), 'Where the task stands')
  save()
  const change = await server.change('PATCH')
  type(field('property-name'), 'State of the task')
  stored = database({ ...status, internal: true })
  await change.answer(409, STALE)
  expect(screen.getByTestId('changed-meanwhile')).toBeTruthy()
  expect(field('property-name').value).toBe('State of the task')
  expect(description().value).toBe('Where the task stands')
  expect((screen.getByLabelText(/Internal/) as HTMLInputElement).checked).toBe(true)
})

it('keeps what is typed while a change is saved, and offers to save it, too', async () => {
  await open({ mode: 'edit', prop: status })
  type(description(), 'Where the task stands')
  save()
  const change = await server.change('PATCH')
  expect(change.body).toEqual({ description: 'Where the task stands' })
  type(field('property-name'), 'State of the task')
  await change.answer(200, { ...status, description: 'Where the task stands' })
  expect(screen.getByText('Saved, except for what you have changed since')).toBeTruthy()
  expect(field('property-name').value).toBe('State of the task')
  save()
  expect((await server.change('PATCH')).body).toEqual({ name: 'State of the task' })
})

it('changes a new property that was created while somebody went on typing, instead of creating another one', async () => {
  await open({ mode: 'create' })
  type(field('property-name'), 'Owner')
  save()
  const create = await server.change('POST')
  expect(create.body).toMatchObject({ type: 'text', name: 'Owner' })
  type(description(), 'Who does it')
  await create.answer(200, { ...status, id: 'owner1', name: 'Owner' })
  expect(screen.getByText('Saved, except for what you have changed since')).toBeTruthy()
  expect(description().value).toBe('Who does it')
  expect(screen.getByTestId('property-save').textContent).toBe('Save')
  save()
  const change = await server.change('PATCH')
  expect(change.path).toBe(`/databases/${DB}/properties/owner1`)
  expect(change.body).toEqual({ description: 'Who does it' })
})
