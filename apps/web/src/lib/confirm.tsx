import { Text } from '@mantine/core'
import { modals } from '@mantine/modals'
import { i18next } from '../i18n/index.ts'
import { useEscape } from './topmost.ts'

function Message({ text, onEscape }: { text: string; onEscape(): void }) {
  useEscape(onEscape)
  return (
    <Text fz="sm" c="dimmed">
      {text}
    </Text>
  )
}

/** A confirmation dialog with our wording. Destructive actions get a red button. */
export function modalsConfirm(options: {
  title: string
  message: string
  confirmLabel: string
  danger?: boolean
  onConfirm(): void | Promise<void>
}) {
  let confirmed = false
  const id = modals.openConfirmModal({
    title: options.title,
    children: <Message text={options.message} onEscape={() => modals.close(id)} />,
    closeOnEscape: false,
    labels: { confirm: options.confirmLabel, cancel: i18next.t('common.cancel') },
    confirmProps: { color: options.danger ? 'red' : undefined, 'data-testid': 'confirm' } as Record<string, unknown>,
    onConfirm: () => {
      // The button is still there while the dialog fades out, and a double click presses it twice.
      if (confirmed) return
      confirmed = true
      void options.onConfirm()
    },
    centered: true,
  })
}
