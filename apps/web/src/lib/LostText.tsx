import { Button, Text } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { errorKey } from '../api/errors.ts'
import { i18next } from '../i18n/index.ts'
import { copyText } from './clipboard.ts'
import { newId } from './ids.ts'

/**
 * Says that something could not be done. If somebody typed a text for it and no field holds that text any more, the
 * message shows it, offers to copy it, and stays until it is closed.
 */
export function notifyFailed({ title, message, text }: { title?: string; message: string; text?: string | undefined }) {
  if (!text?.trim()) {
    notifications.show({ color: 'red', title, message, autoClose: 6000 })
    return
  }
  const id = `lost-${newId()}`
  const copy = async () => {
    try {
      await copyText(text)
      notifications.update({
        id,
        color: 'gray',
        title: undefined,
        message: i18next.t('common.copied'),
        autoClose: 2000,
      })
    } catch (error) {
      console.error('Copying the text failed', error)
      notifications.show({ color: 'red', message: i18next.t('editor.menus.actions.copyFailed') })
    }
  }
  notifications.show({
    id,
    color: 'red',
    title,
    autoClose: false,
    message: (
      <div data-testid="lost-text">
        {message}
        <Text fz="sm" c="bright" my={6} lineClamp={6} style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          {text}
        </Text>
        <Button size="compact-xs" variant="default" onClick={() => void copy()} data-testid="copy-lost-text">
          {i18next.t('common.copyText')}
        </Button>
      </div>
    ),
  })
}

/**
 * For a refusal that arrives when the dialog is closed already, where nobody sees any more what it is about. `name` says
 * what was not saved, `text` is what somebody typed for it.
 */
export const notifyNotSaved = (name: string, error: unknown, text?: string) =>
  notifyFailed({ title: i18next.t('errors.notSaved', { name }), message: i18next.t(errorKey(error)), text })
