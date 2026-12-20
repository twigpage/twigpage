import { notifications } from '@mantine/notifications'
import { useQueryClient } from '@tanstack/react-query'
import { useTranslation } from 'react-i18next'
import { useEditorEnv } from '../context.tsx'
import { drawEverything } from './prepare.ts'
import { isPrinting, setPrinting } from './printing.ts'

/** Draws the whole page and opens the print dialog of the browser, which also saves PDF files. */
export function usePrintPage(): () => void {
  const { editor } = useEditorEnv()
  const { t } = useTranslation()
  const client = useQueryClient()
  return async () => {
    const root = editor.domElement
    if (!root || isPrinting()) return
    const notice = notifications.show({
      message: t('editor.print.preparing'),
      loading: true,
      autoClose: false,
      withCloseButton: false,
    })
    setPrinting(true)
    try {
      const complete = await drawEverything(root, client)
      notifications.hide(notice)
      // The person went to another page meanwhile.
      if (!root.isConnected) return setPrinting(false)
      if (!complete) notifications.show({ color: 'yellow', message: t('editor.print.incomplete'), autoClose: 8000 })
      // Some browsers return from `print` at once and go on with the page as it is until this event.
      window.addEventListener('afterprint', () => setPrinting(false), { once: true })
      window.print()
    } catch (error) {
      console.error('Printing the page failed', error)
      setPrinting(false)
      notifications.hide(notice)
      notifications.show({ color: 'red', message: t('editor.print.failed') })
    }
  }
}
