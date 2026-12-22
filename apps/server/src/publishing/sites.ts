import { generateSshKeyPair, type ManifestCodec, publicKeyOf, type SiteSettings } from '@twigpage/publisher'
import type { PublishRun, PublishSite, PublishTarget, SavePublishSite, UpdatePublishSite } from '@twigpage/schema/api'
import { sql } from 'kysely'
import type { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import { nameOf } from '../core/audit-names.ts'
import type { AppContext } from '../core/context.ts'
import { badRequest, notFound } from '../core/errors.ts'
import { newId } from '../core/ids.ts'
import { refuseStale } from '../core/stale.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db } from '../db/index.ts'
import type { DB } from '../db/types.ts'
import { pageAccess, requireAdmin, requirePage } from '../permissions/index.ts'
import { giveUpOldTargets, leaveTarget, oldTargets, toOldTarget } from './old-targets.ts'
import { overlaps, samePlace } from './targets.ts'

export type SiteRow = import('kysely').Selectable<DB['publish_sites']>
export type RunRow = import('kysely').Selectable<DB['publish_runs']>
export type SaveInput = z.output<typeof SavePublishSite>
export type UpdateInput = z.output<typeof UpdatePublishSite>

/** What `publish_sites.config` holds: everything of a site that has no column of its own. */
export interface SiteConfig extends Omit<SiteSettings, 'name'> {
  target: PublishTarget
}

const CONFIG_KEYS = [
  'baseUrl',
  'language',
  'logoFileId',
  'faviconFileId',
  'accentColor',
  'footerMarkdown',
  'filePattern',
  'linkPattern',
  'noIndex',
  'target',
] as const

export const keyPurpose = (siteId: string) => `publish-site-key:${siteId}`

/**
 * The new value of `publish_sites.wanted` after a change. Counted in SQL, because events raise it at the same time,
 * and always above `published`: otherwise no run would be due.
 */
export const NEXT_STATE = sql<number>`greatest(wanted, published) + 1`

export function siteConfig(row: SiteRow): SiteConfig {
  return row.config as unknown as SiteConfig
}

export function siteSettings(row: SiteRow): SiteSettings {
  const config = siteConfig(row)
  return {
    name: row.name,
    baseUrl: config.baseUrl.replace(/\/+$/, ''),
    language: config.language,
    logoFileId: config.logoFileId,
    faviconFileId: config.faviconFileId,
    accentColor: config.accentColor,
    footerMarkdown: config.footerMarkdown,
    filePattern: config.filePattern,
    linkPattern: config.linkPattern,
    noIndex: config.noIndex,
  }
}

/** The private key never leaves the server; the answer only says which public key belongs to it. */
export async function toSite(db: Db, actor: Actor, row: SiteRow): Promise<PublishSite> {
  const config = siteConfig(row)
  // An administrator who may not read the start page sees the site, but not the page's title.
  const access = await pageAccess(db, actor, row.root_page_id, { allowDeleted: true })
  const lastRun = await db
    .selectFrom('publish_runs')
    .selectAll()
    .where('site_id', '=', row.id)
    .orderBy('created_at', 'desc')
    .limit(1)
    .executeTakeFirst()
  return {
    id: row.id,
    root: { id: row.root_page_id, title: access?.page.title ?? '', icon: access?.page.icon ?? null },
    name: row.name,
    baseUrl: config.baseUrl,
    language: config.language,
    logoFileId: config.logoFileId,
    faviconFileId: config.faviconFileId,
    accentColor: config.accentColor,
    footerMarkdown: config.footerMarkdown,
    filePattern: config.filePattern,
    linkPattern: config.linkPattern,
    noIndex: config.noIndex,
    enabled: row.enabled,
    target: config.target,
    sshPublicKey: row.ssh_public_key,
    oldTargets: (await oldTargets(db, row.id)).map(toOldTarget),
    lastRun: lastRun ? toRun(lastRun) : null,
  }
}

export function toRun(row: RunRow): PublishRun {
  return {
    id: row.id,
    siteId: row.site_id,
    status: row.status,
    startedAt: row.started_at?.toISOString() ?? null,
    finishedAt: row.finished_at?.toISOString() ?? null,
    pages: row.pages,
    uploaded: row.uploaded,
    deleted: row.deleted,
    warnings: row.warnings,
    error: row.error,
  }
}

export async function findSite(db: Db, actor: Actor, siteId: string): Promise<SiteRow> {
  requireAdmin(actor)
  const row = await db.selectFrom('publish_sites').selectAll().where('id', '=', siteId).executeTakeFirst()
  if (!row) throw notFound('Site')
  return row
}

/** A key the person brings, checked here so that a broken key is refused at once and not at the first upload. */
function ownKey(privateKey: string): { privateKey: string; publicKey: string } {
  try {
    const key = `${privateKey.trim()}\n`
    return { privateKey: key, publicKey: publicKeyOf(key) }
  } catch (error) {
    throw badRequest(
      `The private key cannot be used: ${(error as Error).message}. Give an OpenSSH or PEM key without a passphrase.`,
    )
  }
}

/** Advisory lock for choosing a target: two sites that are saved at once could not see each other's. */
const TARGETS_LOCK = 7_318_240_011

const lockTargets = (tx: Tx) => sql`select pg_advisory_xact_lock(${TARGETS_LOCK})`.execute(tx.db)

/** Call it after `lockTargets`. `present`: the site as it is so far. */
async function checkSettings(
  ctx: AppContext,
  tx: Tx,
  siteId: string,
  settings: SaveInput,
  present?: SiteRow,
): Promise<void> {
  // Publishing makes a page public: only somebody who may read it can choose it. A site whose start page is in the
  // trash keeps its settings and can be changed.
  const allowDeleted = present?.root_page_id === settings.rootPageId
  const root = await requirePage(tx.db, tx.actor, settings.rootPageId, 'view', { allowDeleted })
  if (root.page.is_template) throw badRequest('A template cannot be the start page of a site.')
  for (const fileId of [settings.logoFileId, settings.faviconFileId]) {
    if (!fileId) continue
    await ctx.files.open(tx.actor, fileId).catch(() => {
      throw badRequest('The logo or icon of the site is not a file you may use.')
    })
  }
  if (settings.target.kind === 'folder' && !ctx.config.PUBLISH_FOLDER)
    throw badRequest('Folder targets are not available on this server (PUBLISH_FOLDER is not set).')
  if (settings.target.kind === 'folder' && settings.target.path.split('/').some((s) => s === '.' || s === '..'))
    throw badRequest('The folder must not contain "." or ".." segments.')
  if (!/\{(slug|id|sourceId|path|title)\}/.test(settings.filePattern))
    throw badRequest(
      'The file pattern needs a placeholder such as {title}, {slug} or {path}, or every page gets the same file.',
    )
  const others = await tx.db.selectFrom('publish_sites').select(['name', 'config']).where('id', '<>', siteId).execute()
  for (const other of others)
    if (overlaps((other.config as unknown as SiteConfig).target, settings.target))
      throw badRequest(`The site "${other.name}" already uses this target or a folder inside or around it.`)
  const left = await tx.db
    .selectFrom('publish_old_targets')
    .innerJoin('publish_sites', 'publish_sites.id', 'publish_old_targets.site_id')
    .select(['publish_sites.name', 'publish_old_targets.target'])
    .where('publish_sites.id', '<>', siteId)
    .execute()
  for (const old of left)
    if (overlaps(old.target as unknown as PublishTarget, settings.target))
      throw badRequest(
        `Files of the site "${old.name}" still lie at this target and wait to be removed. Wait until they are gone, or leave them there in the settings of that site.`,
      )
}

function configOf(settings: SaveInput): SiteConfig {
  const config: Record<string, unknown> = {}
  for (const key of CONFIG_KEYS) config[key] = settings[key]
  const result = config as unknown as SiteConfig
  result.baseUrl = settings.baseUrl.replace(/\/+$/, '')
  return result
}

/** What the audit log keeps of a site: its settings without any key, and the title of its start page. */
const auditView = async (tx: Tx, name: string, rootPageId: string, config: SiteConfig, enabled: boolean) => ({
  name,
  rootPageId,
  rootPageTitle: await nameOf(tx.db, 'page', rootPageId),
  enabled,
  ...config,
})

export async function createSite(ctx: AppContext, actor: Actor, input: SaveInput): Promise<SiteRow> {
  requireAdmin(actor)
  const id = newId()
  return ctx.transaction(actor, async (tx) => {
    await lockTargets(tx)
    await checkSettings(ctx, tx, id, input)
    const key = input.sshPrivateKey
      ? ownKey(input.sshPrivateKey)
      : generateSshKeyPair(`twigpage-site-${id.slice(0, 8)}`)
    const config = configOf(input)
    // A key made just now is on no server yet: the first run waits for a change or for "Publish now".
    const keyNotOnServer = input.target.kind === 'sftp' && !input.sshPrivateKey
    const row = await tx.db
      .insertInto('publish_sites')
      .values({
        id,
        root_page_id: input.rootPageId,
        name: input.name,
        config: JSON.stringify(config),
        ssh_private_key: ctx.secrets.seal(key.privateKey, keyPurpose(id)),
        ssh_public_key: key.publicKey,
        enabled: input.enabled,
        created_by: actor.userId,
        ...(keyNotOnServer ? { wanted: 0 } : {}),
      })
      .returningAll()
      .executeTakeFirstOrThrow()
    await tx.audit(
      'publish.site_created',
      { kind: 'publish_site', id },
      await auditView(tx, input.name, input.rootPageId, config, input.enabled),
    )
    return row
  })
}

/** The site for a change. Others wait, so that the change starts from what they saved. */
async function lockSite(tx: Tx, siteId: string): Promise<SiteRow> {
  await findSite(tx.db, tx.actor, siteId)
  const row = await tx.db
    .selectFrom('publish_sites')
    .selectAll()
    .where('id', '=', siteId)
    .forNoKeyUpdate()
    .executeTakeFirst()
  if (!row) throw notFound('Site')
  return row
}

export async function updateSite(
  ctx: AppContext,
  actor: Actor,
  siteId: string,
  { removeOldFiles, before: seen, ...input }: UpdateInput,
): Promise<SiteRow> {
  requireAdmin(actor)
  return ctx.transaction(actor, async (tx) => {
    await lockTargets(tx)
    const row = await lockSite(tx, siteId)
    refuseStale(seen, { ...siteConfig(row), name: row.name, enabled: row.enabled, rootPageId: row.root_page_id })
    if (removeOldFiles === false && !input.target) {
      const left = await giveUpOldTargets(tx, siteId)
      if (left.length) await tx.audit('publish.old_files_left', { kind: 'publish_site', id: siteId }, { targets: left })
    }
    if (Object.values(input).every((value) => value === undefined)) return row
    const before = siteConfig(row)
    const merged: SaveInput = {
      ...before,
      name: row.name,
      enabled: row.enabled,
      rootPageId: row.root_page_id,
      ...Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)),
    } as SaveInput
    await checkSettings(ctx, tx, siteId, merged, row)
    const moved = !samePlace(before.target, merged.target)
    if (moved) await leaveTarget(tx, row, merged.target, removeOldFiles ?? true)
    const config = configOf(merged)
    const key = input.sshPrivateKey ? ownKey(input.sshPrivateKey) : null
    const updated = await tx.db
      .updateTable('publish_sites')
      .set({
        name: merged.name,
        root_page_id: merged.rootPageId,
        enabled: merged.enabled,
        config: JSON.stringify(config),
        // Every change of the settings shows on the site: the next run picks it up.
        wanted: NEXT_STATE,
        ...(moved ? { target_used: false } : {}),
        ...(key
          ? { ssh_private_key: ctx.secrets.seal(key.privateKey, keyPurpose(siteId)), ssh_public_key: key.publicKey }
          : {}),
      })
      .where('id', '=', siteId)
      .returningAll()
      .executeTakeFirstOrThrow()
    await tx.audit(
      'publish.site_changed',
      { kind: 'publish_site', id: siteId },
      {
        ...(await auditView(tx, merged.name, merged.rootPageId, config, merged.enabled)),
        keyChanged: key !== null,
        ...(moved ? { oldTarget: before.target, removeOldFiles: removeOldFiles ?? true } : {}),
      },
    )
    return updated
  })
}

/** A new key pair made by the application. The old key stops working on the target once it is removed there. */
export async function newKey(ctx: AppContext, actor: Actor, siteId: string): Promise<SiteRow> {
  return ctx.transaction(actor, async (tx) => {
    await lockSite(tx, siteId)
    const key = generateSshKeyPair(`twigpage-site-${siteId.slice(0, 8)}`)
    const row = await tx.db
      .updateTable('publish_sites')
      .set({ ssh_private_key: ctx.secrets.seal(key.privateKey, keyPurpose(siteId)), ssh_public_key: key.publicKey })
      .where('id', '=', siteId)
      .returningAll()
      .executeTakeFirstOrThrow()
    await tx.audit('publish.site_changed', { kind: 'publish_site', id: siteId }, { keyChanged: true })
    return row
  })
}

const FILE_LIST_PURPOSE = 'publish-file-list'

/**
 * The list of files that stays on the target names link-only pages, too. A web server that delivers it would give
 * their addresses away, so it is encrypted. Not bound to the site: a new site may take over the folder of an old one.
 */
export const fileListCodec = (ctx: AppContext): ManifestCodec => ({
  encode: (json) =>
    JSON.stringify({ version: 1, encrypted: ctx.secrets.seal(json, FILE_LIST_PURPOSE).toString('base64') }),
  decode(content) {
    const { encrypted } = JSON.parse(content) as { encrypted?: unknown }
    if (typeof encrypted !== 'string') return content
    try {
      return ctx.secrets.open(Buffer.from(encrypted, 'base64'), FILE_LIST_PURPOSE)
    } catch {
      throw new Error(
        'it was written with another master key. If the folder belongs to this site, empty it and publish again',
      )
    }
  },
})
