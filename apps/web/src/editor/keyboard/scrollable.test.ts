import { expect, test } from 'vitest'
import { scrollableBox, scrollableText } from './scrollable.ts'

let notify: ((entries: { target: Element }[]) => void) | undefined
globalThis.ResizeObserver = class {
  constructor(callback: ResizeObserverCallback) {
    notify = (entries) => callback(entries as ResizeObserverEntry[], this)
  }
  observe() {}
  unobserve() {}
  disconnect() {}
}

function box(contentWidth: number) {
  const element = document.createElement('div')
  const resize = (width: number) => {
    Object.defineProperty(element, 'scrollWidth', { configurable: true, value: width })
    notify?.([{ target: element }])
  }
  Object.defineProperty(element, 'clientWidth', { value: 100 })
  resize(contentWidth)
  return { element, resize }
}

test('a box can be reached with Tab only while something is cut off', () => {
  const { element, resize } = box(100)
  const stop = scrollableBox(element, 'Table')
  resize(100)
  expect(element.tabIndex).toBe(-1)
  resize(300)
  expect(element.tabIndex).toBe(0)
  expect(element.getAttribute('role')).toBe('group')
  expect(element.getAttribute('aria-label')).toBe('Table')
  resize(80)
  expect(element.hasAttribute('tabindex')).toBe(false)
  resize(300)
  stop()
  expect(element.hasAttribute('tabindex')).toBe(false)
  expect(element.hasAttribute('role')).toBe(false)
})

test('text of the document is a stop for readers, not for writers', () => {
  let change: (editable: boolean) => void = () => {}
  const editor = {
    isEditable: true,
    onEditableChange(listener: (editable: boolean) => void) {
      change = listener
      return () => {
        change = () => {}
      }
    },
  }
  const { element, resize } = box(300)
  const stop = scrollableText(element, 'Code', editor)
  resize(300)
  expect(element.hasAttribute('tabindex')).toBe(false)
  change(false)
  resize(300)
  expect(element.tabIndex).toBe(0)
  change(true)
  expect(element.hasAttribute('tabindex')).toBe(false)
  stop()
})
