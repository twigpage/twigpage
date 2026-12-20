import { notifications } from '@mantine/notifications'
import { i18next } from '../i18n/index.ts'
import { newId } from './ids.ts'

/** A message with one thing to do, for example "Undo". */
export function notifyAction({ message, label, run }: { message: string; label: string; run(): void }) {
  const id = `action-${newId()}`
  notifications.show({
    id,
    message: (
      <span className="tp-undo-toast">
        <span>{message}</span>
        <button
          type="button"
          className="tp-undo-button"
          onClick={() => {
            notifications.hide(id)
            run()
          }}
        >
          {label}
        </button>
      </span>
    ),
    autoClose: 8000,
  })
}

/** For something new that is not opened, because the person has gone on to something else in the meantime. */
export const notifyCreated = (message: string, open: () => void) =>
  notifyAction({ message, label: i18next.t('common.open'), run: open })
