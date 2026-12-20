import type { Locale, NotificationKind } from '@twigpage/schema/api'

export interface MailTexts {
  subjectOne: (line: string) => string
  subjectMany: (count: number) => string
  intro: string
  open: string
  footer: string
  settings: string
  someone: string
  untitled: string
  line: Record<NotificationKind, (who: string, page: string) => string>
}

export const TEXTS: Record<Locale, MailTexts> = {
  en: {
    subjectOne: (line) => line,
    subjectMany: (count) => `${count} new notifications`,
    intro: 'There is something new for you:',
    open: 'Open',
    footer: 'You receive this email because of your notification settings. You can change them here:',
    settings: 'Notification settings',
    someone: 'Somebody',
    untitled: 'Untitled',
    line: {
      mention: (who, page) => `${who} mentioned you in “${page}”`,
      comment: (who, page) => `${who} commented on “${page}”`,
      reply: (who, page) => `${who} replied in “${page}”`,
      assigned: (who, page) => `${who} assigned you to “${page}”`,
      verification_due: (_who, page) => `“${page}” needs to be verified again`,
      page_changed: (who, page) => `${who} changed “${page}”`,
      // These two belong to no page: the excerpt names the site.
      publish_failed: () => 'Publishing a site failed',
      publish_emptied: () => 'A published site has been taken offline',
    },
  },
  de: {
    subjectOne: (line) => line,
    subjectMany: (count) => `${count} neue Benachrichtigungen`,
    intro: 'Es gibt Neues für dich:',
    open: 'Öffnen',
    footer: 'Du erhältst diese E-Mail wegen deiner Einstellungen für Benachrichtigungen. Du kannst sie hier ändern:',
    settings: 'Einstellungen für Benachrichtigungen',
    someone: 'Jemand',
    untitled: 'Ohne Titel',
    line: {
      mention: (who, page) => `${who} hat dich in „${page}“ erwähnt`,
      comment: (who, page) => `${who} hat „${page}“ kommentiert`,
      reply: (who, page) => `${who} hat in „${page}“ geantwortet`,
      assigned: (who, page) => `${who} hat dich bei „${page}“ eingetragen`,
      verification_due: (_who, page) => `„${page}“ muss erneut geprüft werden`,
      page_changed: (who, page) => `${who} hat „${page}“ geändert`,
      publish_failed: () => 'Die Veröffentlichung einer Website ist fehlgeschlagen',
      publish_emptied: () => 'Eine veröffentlichte Website wurde offline genommen',
    },
  },
}
