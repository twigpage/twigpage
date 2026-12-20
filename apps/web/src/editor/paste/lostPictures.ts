import { notifications } from '@mantine/notifications'
import { i18next } from '../../i18n/index.ts'

/** Says that the pictures in a copied text did not come along, and how to get them. */
export function tellLostPictures(): void {
  notifications.show({ id: 'lost-pictures', message: i18next.t('editor.paste.lostPictures'), autoClose: 8000 })
}
