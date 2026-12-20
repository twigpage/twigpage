import { FilePanelController } from '@blocknote/react'
import { Menu } from '@mantine/core'
import { Keyboard, Printer, ScrollText, Search } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { useEditorEnv } from '../context.tsx'
import { MentionMenus } from '../inline/mentions/MentionMenus.tsx'
import { dropExtension } from '../paste/dropExtension.ts'
import { pasteHandler } from '../paste/pasteHandler.ts'
import { usePrintPage } from '../print/usePrintPage.ts'
import type { EditorPart } from '../setup.ts'
import { useCopyMarkdown } from './actions/copyMarkdown.ts'
import { blockKeysExtension } from './blockKeys.ts'
import { TwigpageFilePanel } from './files/FilePanel.tsx'
import { FindBar } from './find/FindBar.tsx'
import { findExtension } from './find/findPlugin.ts'
import { openLink, TwigpageLinkToolbarController } from './link/LinkToolbar.tsx'
import { isValidLink } from './link/links.ts'
import './menus.css'
import { NavigationBridge } from './navigation.tsx'
import { ShortcutsDialog } from './shortcuts/ShortcutsDialog.tsx'
import { isMac, shortcutKeys } from './shortcuts/shortcuts.ts'
import { MoveBlocksDialog } from './side/MoveBlocksDialog.tsx'
import { TwigpageSideMenuController } from './side/SideMenu.tsx'
import { SlashMenu } from './slash/SlashMenu.tsx'
import { setMenus } from './store.ts'
import { TwigpageFormattingToolbarController } from './toolbar/FormattingToolbar.tsx'

/** Paste handling, link clicks, find and the shortcut overview. */
export const menusPart: EditorPart = {
  name: 'menus',
  extensions: () => [findExtension, blockKeysExtension, dropExtension],
  options: () => ({
    pasteHandler,
    links: {
      isValidLink,
      // While editing, a click places the cursor and shows the link toolbar; Ctrl/Cmd+click opens. Readers open with a
      // plain click. Pages of this installation open in the app.
      onClick: (event, editor) => {
        const anchor = (event.target as HTMLElement | null)?.closest('a[href]')
        const href = anchor?.getAttribute('href')
        if (!href) return false
        if (editor.isEditable && !(event.metaKey || event.ctrlKey)) return false
        event.preventDefault()
        openLink(href, event.shiftKey)
        return true
      },
    },
  }),
}

/** Slash menu, mention menus, formatting toolbar, side menu, link toolbar and dialogs, rendered inside the editor view. */
export function MenusUi() {
  return (
    <>
      <NavigationBridge />
      <SlashMenu />
      <MentionMenus />
      <TwigpageFormattingToolbarController />
      <TwigpageLinkToolbarController />
      <FilePanelController filePanel={TwigpageFilePanel} />
      <TwigpageSideMenuController />
      <FindBar />
      <ShortcutsDialog />
      <MoveBlocksDialog />
    </>
  )
}

/** Entries of the page's "more" menu that belong to the editor. `onDone` closes a menu that does not close itself. */
export function EditorMenuItems({ onDone = () => {} }: { onDone?: () => void }) {
  const { editor } = useEditorEnv()
  const { t } = useTranslation()
  const copyMarkdown = useCopyMarkdown()
  const print = usePrintPage()
  const mac = isMac()
  const hint = (keys: string) => shortcutKeys(keys, mac).join(mac ? '' : '+')

  return (
    <>
      <Menu.Item
        leftSection={<ScrollText size={16} />}
        onClick={() => {
          onDone()
          void copyMarkdown()
        }}
        data-testid="copy-markdown"
      >
        {t('editor.menus.actions.copyMarkdown')}
      </Menu.Item>
      <Menu.Item
        leftSection={<Printer size={16} />}
        onClick={() => {
          onDone()
          print()
        }}
        data-testid="print-page"
      >
        {t('editor.print.action')}
      </Menu.Item>
      <Menu.Item
        leftSection={<Search size={16} />}
        rightSection={<span className="tp-menu-hint">{hint('Mod-f')}</span>}
        onClick={() => {
          onDone()
          setMenus(editor, { findOpen: true })
        }}
        data-testid="open-find"
      >
        {t('editor.menus.actions.find')}
      </Menu.Item>
      <Menu.Item
        leftSection={<Keyboard size={16} />}
        rightSection={<span className="tp-menu-hint">{hint('Mod-/')}</span>}
        onClick={() => {
          onDone()
          setMenus(editor, { shortcutsOpen: true })
        }}
        data-testid="open-shortcuts"
      >
        {t('editor.menus.actions.shortcuts')}
      </Menu.Item>
    </>
  )
}
