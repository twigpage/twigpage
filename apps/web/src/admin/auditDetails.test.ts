import i18next from 'i18next'
import { beforeAll, describe, expect, it } from 'vitest'
import de from '../i18n/de.json' with { type: 'json' }
import en from '../i18n/en.json' with { type: 'json' }
import { auditDetails } from './auditDetails.ts'

const ADA = '01a280af-0000-7000-8000-000000000001'
const TEAM = '01a280af-0000-7000-8000-000000000002'
const SPACE = '01a280af-0000-7000-8000-000000000003'

beforeAll(async () => {
  await i18next.init({ resources: { en: { translation: en }, de: { translation: de } }, lng: 'en' })
})

const details = (action: string, data: Record<string, unknown>, language = 'en') =>
  auditDetails({ action, data }, i18next.getFixedT(language), (value) => `on ${value.slice(0, 10)}`)

describe('details of audit entries', () => {
  it('shows names before and after a change', () => {
    expect(details('group.updated', { name: 'Editors', oldName: 'Writers' })).toEqual(['Before: “Writers”'])
    expect(details('user.renamed', { from: 'Robot', to: 'Helper', name: 'Helper' })).toEqual(['“Robot” → “Helper”'])
    expect(details('space.updated', { fields: ['name', 'description'], name: 'B', oldName: 'A' })).toEqual([
      'Before: “A”',
      'Changed: name, description',
    ])
  })

  it('counts pages only when there are more than the page itself, and names the space and the kind', () => {
    const one = { name: 'Notes', kind: 'page', pages: 1, spaceId: SPACE, space: 'Handbook' }
    expect(details('page.deleted', one)).toEqual(['Space: Handbook'])
    expect(details('page.purged', { ...one, kind: 'database', pages: 12 })).toEqual([
      'Database',
      'Space: Handbook',
      '12 pages in all',
    ])
    expect(details('page.restored', { name: 'Notes', pages: 3, spaceId: SPACE, space: 'Handbook' })).toEqual([
      'Space: Handbook',
      '3 pages in all',
    ])
    expect(details('space.purged', { name: 'Handbook', pages: 1 })).toEqual(['1 page'])
  })

  it('counts sessions and tokens', () => {
    expect(details('user.disabled', { sessions: 2, tokens: 1, name: 'Ada Admin' })).toEqual([
      '2 sessions ended',
      '1 token revoked',
    ])
    expect(details('user.sessions_ended', { sessions: 1 })).toEqual(['1 session ended'])
  })

  it('lists grants with names and the roles of the sharing dialog', () => {
    const grants = [
      { subject: { kind: 'user', id: ADA }, role: 'full', name: 'Ada Admin' },
      { subject: { kind: 'group', id: TEAM }, role: 'edit', name: 'Team' },
      { subject: { kind: 'everyone' }, role: 'view' },
      // From before names were stored.
      { subject: { kind: 'user', id: ADA }, role: 'comment' },
      { subject: { kind: 'group', id: TEAM }, role: 'view' },
    ]
    expect(details('page.access_changed', { grants, name: 'Notes' })).toEqual([
      'Ada Admin: Full access',
      'Team: Can edit',
      'Everyone signed in: Can view',
      'Unknown person: Can comment',
      'Unknown group: Can view',
    ])
    expect(details('page.access_changed', { grants: [] })).toEqual(['No access rules'])
    expect(details('group.deleted', { name: 'Team', grants: 4 })).toEqual(['4 access rules removed'])
  })

  it('names users, scopes, reasons and groups in the sign-in provider', () => {
    expect(details('token.created', { userId: ADA, userName: 'Ada Admin', name: 'Key', scope: 'read' })).toEqual([
      'User: Ada Admin',
      'Permission: Read only',
    ])
    expect(details('user.admin_granted', { reason: 'configuration' })).toEqual(['By configuration'])
    expect(details('group.created', { name: 'Team', externalId: 'team-writers' })).toEqual([
      'Group in the sign-in provider: team-writers',
    ])
    expect(details('group.created', { name: 'Team', externalId: null })).toEqual([])
    expect(details('group.updated', { externalId: null, name: 'Team' })).toEqual([
      'No group in the sign-in provider any more',
    ])
  })

  it('reads the source by the action', () => {
    expect(details('group.member_removed', { userId: ADA, userName: 'Ada Admin', source: 'provider' })).toEqual([
      'User: Ada Admin',
      'Came from the sign-in provider',
    ])
    expect(details('group.member_removed', { userId: ADA, source: 'manual' })).toEqual(['Had been added by hand'])
    expect(details('import.started', { source: 'wiki', spaceId: SPACE, space: 'Handbook' })).toEqual([
      'Source: wiki',
      'Space: Handbook',
    ])
  })

  it('shows what webhooks recorded', () => {
    expect(
      details('webhook.created', { origin: 'https://hooks.example.com', events: ['page.created', 'page.deleted'] }),
    ).toEqual(['Address: https://hooks.example.com', 'Events: page.created, page.deleted'])
    expect(details('webhook.updated', { fields: ['url', 'enabled', 'somethingNew'] })).toEqual([
      'Changed: address, on or off, somethingNew',
    ])
    expect(details('webhook.disabled', { error: 'HTTP 500', name: 'Hook' })).toEqual(['Error: HTTP 500'])
  })

  it('shows the time and name of a restored version', () => {
    const at = '2026-03-04T05:06:07.000Z'
    expect(details('page.version_restored', { versionId: ADA, versionAt: at })).toEqual(['Version of on 2026-03-04'])
    expect(details('page.version_restored', { versionId: ADA, versionAt: at, versionName: 'Release' })).toEqual([
      'Version “Release” of on 2026-03-04',
    ])
  })

  it('shows what websites recorded, without the settings that say little', () => {
    const folder = { kind: 'folder', path: 'docs' }
    const sftp = { kind: 'sftp', host: 'files.example.com', port: 2222, username: 'web', path: 'site' }
    const created = {
      name: 'Docs',
      rootPageId: ADA,
      rootPageTitle: 'Handbook',
      enabled: true,
      baseUrl: 'https://docs.example.com',
      language: 'en',
      logoFileId: null,
      faviconFileId: null,
      accentColor: '#123456',
      footerMarkdown: 'A long footer',
      filePattern: '{path}.html',
      linkPattern: '{path}',
      noIndex: false,
      target: folder,
    }
    expect(details('publish.site_created', created)).toEqual([
      'Start page: Handbook',
      'Web address: https://docs.example.com',
      'Target: Folder on the server: docs',
      'Publishing on',
    ])
    expect(
      details('publish.site_changed', {
        ...created,
        enabled: false,
        target: sftp,
        oldTarget: folder,
        keyChanged: true,
        removeOldFiles: false,
      }),
    ).toEqual([
      'Start page: Handbook',
      'Web address: https://docs.example.com',
      'Target: SFTP server: web@files.example.com:2222:site',
      'Earlier target: Folder on the server: docs',
      'Files at the earlier target stay',
      'Publishing off',
      'New key',
    ])
    expect(details('publish.site_changed', { keyChanged: false })).toEqual([])
    expect(details('publish.old_files_left', { targets: [folder] })).toEqual([
      'Files left at: Folder on the server: docs',
    ])
    expect(details('publish.old_files_removed', { target: folder, deleted: 7 })).toEqual([
      'Target: Folder on the server: docs',
      '7 files removed',
    ])
    expect(details('publish.site_deleted', { name: 'Docs', filesRemoved: true })).toEqual([
      'Files removed from the target',
    ])
    expect(
      details('publish.site_deleted', { name: 'Docs', filesRemoved: false, filesLeftAt: ['the folder docs'] }),
    ).toEqual(['Files left online', 'Files left at: the folder docs'])
  })

  it('never shows ids, and shows plain values of keys it does not know', () => {
    expect(
      details('admin.access_granted', {
        copiedFrom: SPACE,
        userId: ADA,
        spaceId: SPACE,
        versionId: ADA,
        rootPageId: ADA,
        deliveryId: ADA,
        name: 'Notes',
      }),
    ).toEqual([])
    expect(
      details('future.action', {
        reviewer: 'Ada Admin',
        count: 3,
        urgent: true,
        otherId: ADA,
        nested: { a: 1 },
        list: ['a'],
        empty: '',
      }),
    ).toEqual(['reviewer: Ada Admin', 'count: 3', 'urgent: true'])
  })

  it('has every text in German too', () => {
    expect(details('page.purged', { kind: 'database', pages: 2, space: 'Handbuch' }, 'de')).toEqual([
      'Datenbank',
      'Bereich: Handbuch',
      '2 Seiten insgesamt',
    ])
    expect(details('group.updated', { oldName: 'Alt' }, 'de')).toEqual(['Vorher: „Alt“'])
  })
})
