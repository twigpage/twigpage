import { afterEach, expect, it } from 'vitest'
import { stillHere } from './attention.ts'

const add = (html: string) => {
  document.body.insertAdjacentHTML('beforeend', html)
  return document.body.lastElementChild as HTMLElement
}
afterEach(() => {
  document.body.replaceChildren()
  history.replaceState(null, '', '/')
})

it('knows that somebody is still there after a click and after looking around', () => {
  const button = add('<button type="button">New</button>')
  button.focus()
  const here = stillHere()
  button.blur()
  add('<button type="button">Other</button>').focus()
  expect(here()).toBe(true)
})

it('knows that somebody has gone on: another page, another field, a dialog, or typing', () => {
  const field = add('<input>') as HTMLInputElement
  const onPage = stillHere()
  history.replaceState(null, '', '/p/other')
  expect(onPage()).toBe(false)

  const beside = stillHere()
  field.focus()
  expect(beside()).toBe(false)

  const inField = stillHere()
  expect(inField()).toBe(true)
  field.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, data: 'a' }))
  expect(inField()).toBe(false)

  const behind = stillHere()
  const dialog = add('<div role="dialog"><button type="button">Close</button></div>')
  dialog.querySelector('button')!.focus()
  expect(behind()).toBe(false)
})

it('takes a page whose title changed in the address for the same place', () => {
  const id = '0193a5b2-7c41-7d2e-9f3a-1b2c3d4e5f60'
  history.replaceState(null, '', `/p/${id}`)
  const here = stillHere()
  history.replaceState(null, '', `/p/plan-for-the-week-${id}`)
  expect(here()).toBe(true)
  history.replaceState(null, '', `/p/roadmap-${id}`)
  expect(here()).toBe(true)
  history.replaceState(null, '', '/p/roadmap-0193a5b2-7c41-7d2e-9f3a-aaaaaaaaaaaa')
  expect(here()).toBe(false)
})
