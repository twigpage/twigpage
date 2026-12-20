import { notifications } from '@mantine/notifications'
import { errorKey } from '../api/errors.ts'
import { i18next } from '../i18n/index.ts'

export function notifyError(error: unknown, fallbackKey?: string) {
  const key = errorKey(error)
  notifications.show({
    color: 'red',
    message: i18next.t(key === 'errors.generic' && fallbackKey ? fallbackKey : key),
    autoClose: 6000,
  })
}

export function notifySuccess(message: string) {
  notifications.show({ message, autoClose: 2500 })
}
