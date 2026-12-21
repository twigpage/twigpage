import { MantineProvider } from '@mantine/core'
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeAll, expect, it } from 'vitest'
import { PersonAvatar } from './PersonAvatar.tsx'
import { colorOf, PERSON_COLORS } from './personColor.ts'

beforeAll(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as typeof window.matchMedia
})
afterEach(cleanup)

function placeholderOf(user: { id: string; name: string } | null) {
  const { container } = render(
    <MantineProvider>
      <PersonAvatar user={user} />
    </MantineProvider>,
  )
  return container.querySelector<HTMLElement>('.mantine-Avatar-placeholder')!
}

it('gives the same id the same colour, taken from the palette', () => {
  expect(colorOf('user-1')).toBe(colorOf('user-1'))
  for (const id of ['a', 'b', 'user-1', '0193a5b2-7c41-7d2e-9f3a-1b2c3d4e5f60'])
    expect(PERSON_COLORS).toContain(colorOf(id))
})

/** The colour as the browser writes it back (jsdom turns hex into rgb()). */
function normalized(color: string): string {
  const el = document.createElement('div')
  el.style.background = color
  return el.style.background
}

it('colours the placeholder by id, whatever the name is', () => {
  const one = placeholderOf({ id: 'user-1', name: 'Alex Example' })
  expect(one.style.background).toBe(normalized(colorOf('user-1')))
  cleanup()
  const renamed = placeholderOf({ id: 'user-1', name: 'Zoe Other' })
  expect(renamed.style.background).toBe(normalized(colorOf('user-1')))
})

it('uses grey without a person', () => {
  expect(placeholderOf(null).style.background).toContain('gray-5')
})
