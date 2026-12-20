import { afterEach, expect, test } from 'vitest'
import { lightColoursOnPaper } from './colours.ts'

lightColoursOnPaper(window)
const root = document.documentElement

afterEach(() => {
  root.removeAttribute('data-mantine-color-scheme')
  document.body.innerHTML = ''
})

test('paper gets the light colours, and the app its dark ones back', () => {
  root.setAttribute('data-mantine-color-scheme', 'dark')
  document.body.innerHTML = '<div class="editor dark" data-color-scheme="dark" data-mantine-color-scheme="dark"></div>'
  const before = document.documentElement.outerHTML
  window.dispatchEvent(new Event('beforeprint'))
  const editor = document.querySelector('.editor')!
  expect(root.getAttribute('data-mantine-color-scheme')).toBe('light')
  expect(editor.getAttribute('data-color-scheme')).toBe('light')
  expect(editor.className).toBe('editor light')
  // Some browsers say it twice, for the preview and for the paper.
  window.dispatchEvent(new Event('beforeprint'))
  window.dispatchEvent(new Event('afterprint'))
  expect(document.documentElement.outerHTML).toBe(before)
})

test('a light app stays as it is', () => {
  root.setAttribute('data-mantine-color-scheme', 'light')
  const before = document.documentElement.outerHTML
  window.dispatchEvent(new Event('beforeprint'))
  expect(document.documentElement.outerHTML).toBe(before)
  window.dispatchEvent(new Event('afterprint'))
  expect(document.documentElement.outerHTML).toBe(before)
})
