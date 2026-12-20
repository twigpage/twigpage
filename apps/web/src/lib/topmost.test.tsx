import { MantineProvider, Menu } from '@mantine/core'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { browserFeatures } from '../../test/dialogs.tsx'
import { closeMenus } from './topmost.ts'

browserFeatures()

/** An open menu of the library, with the focus on its first entry. */
async function openMenu(returnFocus: boolean) {
  render(
    <MantineProvider>
      <Menu returnFocus={returnFocus}>
        <Menu.Target>
          <button type="button">More</button>
        </Menu.Target>
        <Menu.Dropdown>
          <Menu.Item>First</Menu.Item>
        </Menu.Dropdown>
      </Menu>
    </MantineProvider>,
  )
  const button = screen.getByRole('button', { name: 'More' })
  button.focus()
  fireEvent.click(button)
  const menu = await screen.findByRole('menu')
  await waitFor(() => expect(menu.contains(document.activeElement)).toBe(true))
  return { button, menu }
}

describe('closeMenus', () => {
  afterEach(cleanup)

  it('goes on at once when no menu has the focus', () => {
    const then = vi.fn()
    closeMenus(then)
    expect(then).toHaveBeenCalledTimes(1)
  })

  it('goes on when the button of the menu has the focus again, not while the menu is closing', async () => {
    const { button } = await openMenu(true)
    const focused: (Element | null)[] = []
    act(() => closeMenus(() => focused.push(document.activeElement)))
    await waitFor(() => expect(focused).toHaveLength(1))
    expect(focused).toEqual([button])
  })

  it('does not wait forever for a menu that does not give the focus back', async () => {
    await openMenu(false)
    const then = vi.fn()
    act(() => closeMenus(then))
    await waitFor(() => expect(then).toHaveBeenCalledTimes(1), { timeout: 2000 })
  })
})
