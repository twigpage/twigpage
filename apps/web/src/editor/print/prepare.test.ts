import type { QueryClient } from '@tanstack/react-query'
import { beforeEach, expect, test, vi } from 'vitest'
import { drawEverything } from './prepare.ts'
import { DRAWING } from './printing.ts'

let fetching = 0
const client = { isFetching: () => fetching } as unknown as QueryClient

function root(html: string): HTMLElement {
  document.body.innerHTML = `<div id="root">${html}</div>`
  return document.querySelector('#root')!
}

beforeEach(() => {
  fetching = 0
  // Not in jsdom.
  Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: Promise.resolve() } })
  HTMLImageElement.prototype.decode = vi.fn(async () => {})
})

test('waits for blocks that are still drawn and for data', async () => {
  const element = root(`<p ${DRAWING}=""></p>`)
  fetching = 1
  let done = false
  const work = drawEverything(element, client).then((complete) => {
    done = true
    return complete
  })
  await new Promise((resolve) => setTimeout(resolve, 400))
  expect(done).toBe(false)
  element.querySelector('p')!.removeAttribute(DRAWING)
  await new Promise((resolve) => setTimeout(resolve, 400))
  expect(done).toBe(false)
  fetching = 0
  expect(await work).toBe(true)
})

test('says when something is missing after the limit', async () => {
  expect(await drawEverything(root(`<p ${DRAWING}=""></p>`), client, 200)).toBe(false)
  // A picture that never arrives must not hold the dialog back for ever.
  const element = root('<img alt="">')
  HTMLImageElement.prototype.decode = () => new Promise(() => {})
  expect(await drawEverything(element, client, 600)).toBe(false)
})

test('a broken picture is no reason to wait', async () => {
  const element = root('<img alt="">')
  HTMLImageElement.prototype.decode = () => Promise.reject(new Error('broken'))
  expect(await drawEverything(element, client)).toBe(true)
})

test('wide database tables are printed smaller, but stay readable', async () => {
  const element = root('<div class="tp-database-view"><div class="tp-table-scroll"></div></div>')
  const table = element.querySelector<HTMLElement>('.tp-table-scroll')!
  const zoomAt = async (width: number) => {
    Object.defineProperty(table, 'scrollWidth', { configurable: true, value: width })
    await drawEverything(element, client)
    return Number(table.style.getPropertyValue('--tp-print-zoom'))
  }
  expect(await zoomAt(500)).toBe(1)
  expect(await zoomAt(850)).toBe(0.8)
  expect(await zoomAt(5000)).toBe(0.65)
})
