import type { AuditEntry } from '@twigpage/schema/api'
import type { TFunction } from 'i18next'

type Entry = Pick<AuditEntry, 'action' | 'data'>

/** Turns a time of the entry into text, in the language of the app. */
type FormatDate = (value: string) => string

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Keys that are never shown on their own: ids say nothing to a person, the name is in the "For" column, and the other
 * settings of a website would fill the line without telling what happened.
 */
const HIDDEN = new Set([
  'name',
  'userId',
  'spaceId',
  'versionId',
  'rootPageId',
  'copiedFrom',
  'deliveryId',
  'to',
  'language',
  'logoFileId',
  'faviconFileId',
  'accentColor',
  'footerMarkdown',
  'filePattern',
  'linkPattern',
  'noIndex',
])

/** Known keys in the order in which they read best; others follow. */
const ORDER = [
  'kind',
  'from',
  'oldName',
  'versionAt',
  'versionName',
  'userName',
  'scope',
  'source',
  'reason',
  'externalId',
  'space',
  'pages',
  'sessions',
  'tokens',
  'grants',
  'fields',
  'origin',
  'events',
  'error',
  'rootPageTitle',
  'baseUrl',
  'target',
  'oldTarget',
  'removeOldFiles',
  'enabled',
  'keyChanged',
  'targets',
  'deleted',
  'filesRemoved',
  'filesLeftAt',
]
const rank = (key: string) => {
  const place = ORDER.indexOf(key)
  return place === -1 ? ORDER.length : place
}

const isCount = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const texts = (value: unknown): string[] =>
  Array.isArray(value) ? value.filter((one): one is string => typeof one === 'string') : []

/** Where a website goes, in one line, like on the publishing page. */
function targetText(t: TFunction, target: unknown): string | null {
  if (typeof target !== 'object' || target === null) return null
  const place = target as { kind?: unknown; path?: unknown; username?: unknown; host?: unknown; port?: unknown }
  if (typeof place.path !== 'string') return null
  if (place.kind === 'folder') return `${t('admin.targetKinds.folder')}: ${place.path}`
  if (place.kind !== 'sftp') return null
  const port = place.port === 22 || place.port === undefined ? '' : `:${String(place.port)}`
  return `${t('admin.targetKinds.sftp')}: ${String(place.username)}@${String(place.host)}${port}:${place.path}`
}

function grantText(t: TFunction, grant: unknown): string | null {
  if (typeof grant !== 'object' || grant === null) return null
  const { subject, role, name } = grant as { subject?: { kind?: unknown }; role?: unknown; name?: unknown }
  if (typeof role !== 'string') return null
  const who =
    subject?.kind === 'everyone'
      ? t('share.everyone')
      : typeof name === 'string'
        ? name
        : // Entries from before names were stored.
          t(subject?.kind === 'group' ? 'admin.auditDetails.unknownGroup' : 'admin.auditDetails.unknownUser')
  const roleText = t(`share.roles.${role}`, { defaultValue: role })
  return t('admin.auditDetails.grant', { name: who, role: roleText })
}

/** The texts for one key, or null for a key this version does not know. */
function known(t: TFunction, date: FormatDate, entry: Entry, key: string, value: unknown): string[] | null {
  const { action, data } = entry
  switch (key) {
    case 'oldName':
      return typeof value === 'string' ? [t('admin.auditDetails.before', { name: value })] : []
    case 'from':
      return typeof value === 'string' && typeof data.to === 'string'
        ? [t('admin.auditDetails.renamed', { from: value, to: data.to })]
        : []
    case 'pages':
      if (!isCount(value)) return []
      // A space counts all its pages; a page counts itself, so one says nothing.
      if (action.startsWith('space.')) return [t('admin.auditDetails.pagesInSpace', { count: value })]
      return value > 1 ? [t('admin.auditDetails.pages', { count: value })] : []
    case 'space':
      return typeof value === 'string' ? [t('admin.auditDetails.space', { name: value })] : []
    case 'kind':
      return typeof value === 'string' && value !== 'page'
        ? [t(`admin.auditDetails.kinds.${value}`, { defaultValue: value })]
        : []
    case 'sessions':
      return isCount(value) ? [t('admin.auditDetails.sessions', { count: value })] : []
    case 'tokens':
      return isCount(value) ? [t('admin.auditDetails.tokens', { count: value })] : []
    case 'grants':
      if (isCount(value)) return [t('admin.auditDetails.grantsRemoved', { count: value })]
      if (!Array.isArray(value)) return []
      if (value.length === 0) return [t('admin.auditDetails.noGrants')]
      return value.flatMap((grant) => grantText(t, grant) ?? [])
    case 'userName':
      return typeof value === 'string' ? [t('admin.auditDetails.user', { name: value })] : []
    case 'scope': {
      if (typeof value !== 'string') return []
      const scope = t(`settings.scopes.${value}`, { defaultValue: value })
      return [t('admin.auditDetails.scope', { scope })]
    }
    case 'reason':
      return value === 'configuration' ? [t('admin.auditDetails.byConfiguration')] : null
    case 'externalId':
      if (typeof value === 'string' && value) return [t('admin.auditDetails.externalId', { id: value })]
      // Only a change can take it away; a new group without one says nothing.
      return action === 'group.updated' && value === null ? [t('admin.auditDetails.noExternalId')] : []
    case 'source':
      if (typeof value !== 'string') return []
      // How somebody was a member of the group, or where an import comes from.
      if (action === 'group.member_removed')
        return [t(`admin.auditDetails.memberSource.${value}`, { defaultValue: value })]
      return [t('admin.auditDetails.importSource', { source: value })]
    case 'error':
      return typeof value === 'string' && value ? [t('admin.auditDetails.error', { error: value })] : []
    case 'origin':
      return typeof value === 'string' ? [t('admin.auditDetails.origin', { origin: value })] : []
    case 'events':
      return texts(value).length ? [t('admin.auditDetails.events', { events: texts(value).join(', ') })] : []
    case 'fields': {
      const fields = texts(value).map((field) => t(`admin.auditDetails.fieldNames.${field}`, { defaultValue: field }))
      return fields.length ? [t('admin.auditDetails.fields', { fields: fields.join(', ') })] : []
    }
    case 'versionAt':
      if (typeof value !== 'string') return []
      return typeof data.versionName === 'string'
        ? [t('admin.auditDetails.versionNamed', { name: data.versionName, date: date(value) })]
        : [t('admin.auditDetails.version', { date: date(value) })]
    case 'rootPageTitle':
      return typeof value === 'string' ? [t('admin.auditDetails.rootPage', { title: value })] : []
    case 'baseUrl':
      return typeof value === 'string' ? [t('admin.auditDetails.baseUrl', { url: value })] : []
    case 'target': {
      const text = targetText(t, value)
      return text ? [t('admin.auditDetails.target', { target: text })] : []
    }
    case 'oldTarget': {
      const text = targetText(t, value)
      return text ? [t('admin.auditDetails.oldTarget', { target: text })] : []
    }
    case 'targets': {
      const places = Array.isArray(value) ? value.flatMap((one) => targetText(t, one) ?? []) : []
      return places.length ? [t('admin.auditDetails.filesLeftAt', { targets: places.join(', ') })] : []
    }
    case 'filesLeftAt':
      return texts(value).length ? [t('admin.auditDetails.filesLeftAt', { targets: texts(value).join(', ') })] : []
    case 'enabled':
      return typeof value === 'boolean'
        ? [t(value ? 'admin.auditDetails.publishingOn' : 'admin.auditDetails.publishingOff')]
        : []
    case 'keyChanged':
      return value === true ? [t('admin.auditDetails.keyChanged')] : []
    case 'removeOldFiles':
      return typeof value === 'boolean'
        ? [t(value ? 'admin.auditDetails.oldFilesRemoved' : 'admin.auditDetails.oldFilesKept')]
        : []
    case 'filesRemoved':
      return typeof value === 'boolean'
        ? [t(value ? 'admin.auditDetails.filesRemoved' : 'admin.auditDetails.filesKept')]
        : []
    case 'deleted':
      return isCount(value) ? [t('admin.auditDetails.filesDeleted', { count: value })] : []
    case 'versionName':
      // Shown with the time of the version; alone only when that is missing.
      return typeof value === 'string' && typeof data.versionAt !== 'string'
        ? [t('admin.auditDetails.versionName', { name: value })]
        : []
    default:
      return HIDDEN.has(key) ? [] : null
  }
}

/** What an entry recorded, in plain words: one short text per detail. Ids are left out, they say nothing to people. */
export function auditDetails(entry: Entry, t: TFunction, date: FormatDate): string[] {
  const parts: string[] = []
  // Stored objects come back with their keys in no useful order.
  const keys = Object.keys(entry.data).sort((a, b) => rank(a) - rank(b))
  for (const key of keys) {
    const value = entry.data[key]
    const shown = known(t, date, entry, key, value)
    if (shown) {
      parts.push(...shown)
      continue
    }
    // A newer server may record more than this version knows. Plain values are better than nothing.
    if (typeof value === 'string' && value && !UUID.test(value)) parts.push(`${key}: ${value}`)
    else if (typeof value === 'number' || typeof value === 'boolean') parts.push(`${key}: ${String(value)}`)
  }
  return parts
}
