import { createExtension } from '@blocknote/core'
import { SideMenuExtension } from '@blocknote/core/extensions'

/**
 * Keys for what BlockNote offers to the mouse only: the box of a task, the arrow of a toggle, the toolbar over a
 * selection and the menu beside a block.
 */

interface Editor {
  isEditable: boolean
  domElement?: HTMLElement | undefined
  focus(): void
  getTextCursorPosition(): { block: { id: string } }
  getExtension(extension: typeof SideMenuExtension): ReturnType<ReturnType<typeof SideMenuExtension>> | undefined
}

export const blockKeysExtension = createExtension({
  key: 'twigpageBlockKeys',
  keyboardShortcuts: {
    'Mod-Enter': ({ editor }) => switchBlock(editor as unknown as Editor),
    // The key other text editors use for their toolbar.
    'Alt-F10': ({ editor }) => focusToolbar() || openBlockMenu(editor as unknown as Editor),
  },
})

const blockElement = (editor: Editor, id: string): HTMLElement | null =>
  editor.domElement?.querySelector<HTMLElement>(`.bn-block[data-id="${CSS.escape(id)}"]`) ?? null

/** Ticks the task, or opens and closes the toggle, the caret is in. */
function switchBlock(editor: Editor): boolean {
  const { id } = editor.getTextCursorPosition().block
  const element = blockElement(editor, id)
  const control =
    element?.querySelector<HTMLElement>(':scope > .bn-toggle-frame > .bn-toggle-button') ??
    element?.querySelector<HTMLElement>(':scope > [data-content-type="checkListItem"] input')
  if (!control) return false
  control.click()
  return true
}

const toolbar = () => document.querySelector<HTMLElement>('.bn-formatting-toolbar')

const buttonsOf = (element: HTMLElement) => [...element.querySelectorAll<HTMLElement>('button:not(:disabled)')]

function focusToolbar(): boolean {
  const first = toolbar() && buttonsOf(toolbar()!)[0]
  first?.focus()
  return Boolean(first)
}

/** Names the toolbar and adds the keys a toolbar has: the arrows go through it, Escape leads back to the text. */
export function setUpToolbar(editor: Pick<Editor, 'focus'>, name: string): (() => void) | undefined {
  const element = toolbar()
  if (!element) return undefined
  element.setAttribute('aria-label', name)
  const onKeyDown = (event: KeyboardEvent) => {
    const buttons = buttonsOf(element)
    const at = buttons.indexOf(event.target as HTMLElement)
    // Menus and fields that open from the toolbar have keys of their own.
    if (at < 0) return
    if (event.key === 'Escape') editor.focus()
    else if (event.key === 'ArrowRight') buttons[(at + 1) % buttons.length]?.focus()
    else if (event.key === 'ArrowLeft') buttons.at(at - 1)?.focus()
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  element.addEventListener('keydown', onKeyDown)
  return () => element.removeEventListener('keydown', onKeyDown)
}

/** Opens the menu the handle beside a block has, for the block with the caret. Closing it leads back to the text. */
function openBlockMenu(editor: Editor): boolean {
  const sideMenu = editor.getExtension(SideMenuExtension)
  const { id } = editor.getTextCursorPosition().block
  const element = blockElement(editor, id)
  if (!sideMenu || !element || !editor.isEditable) return false
  sideMenu.store.setState({ show: true, blockId: id, referencePos: element.getBoundingClientRect() } as never)
  const press = (tries: number) => {
    const handle = document.querySelector<HTMLElement>('.bn-side-menu button[aria-haspopup="menu"]')
    if (handle) {
      handle.click()
      focusFirstItem(20)
    } else if (tries > 0) requestAnimationFrame(() => press(tries - 1))
  }
  requestAnimationFrame(() => press(10))
  return true
}

/**
 * The menu itself takes the focus a moment after it has opened; the first entry gets it after that. Doing it earlier
 * would let the menu take the focus back, perhaps after the next key.
 */
function focusFirstItem(tries: number): void {
  requestAnimationFrame(() => {
    const menu = document.querySelector<HTMLElement>('.bn-drag-handle-menu')
    const focused = document.activeElement
    if (menu?.contains(focused) && focused?.matches('[role="menuitem"]')) return
    if (menu?.contains(focused) || (menu && tries === 0)) menu.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
    else if (tries > 0) focusFirstItem(tries - 1)
  })
}
