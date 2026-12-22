import { MANIFEST_PATH, type UploadTarget, upload } from '@twigpage/publisher'
import type { PublishTarget } from '@twigpage/schema/api'
import { systemActor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { badRequest } from '../core/errors.ts'
import { activeAdmins } from '../permissions/index.ts'
import { due, type OldTargetRow, oldTargets } from './old-targets.ts'
import { fileListCodec, keyPurpose, type SiteRow, siteConfig } from './sites.ts'
import { explain, openTarget, overlaps, PublishError, sameServer } from './targets.ts'

/**
 * Taking files of a site away from its present or an earlier target. Only files that the list on the target names are
 * removed, so nothing that somebody else put there.
 */

export const actor = systemActor('Publishing')

/** A target together with the key that opens it. */
export interface Place {
  siteId: string
  target: PublishTarget
  /** The site's private key, sealed. */
  key: Buffer | null
}

export const placeOf = (site: SiteRow): Place => ({
  siteId: site.id,
  target: siteConfig(site).target,
  key: site.ssh_private_key,
})

/** On the server that the site still uses, its present key and host key count: they are the ones people look after. */
function placeOfOld(row: OldTargetRow, site: SiteRow): Place {
  const target = row.target as unknown as PublishTarget
  const present = placeOf(site)
  return site.target_used && sameServer(target, present.target)
    ? { ...present, target: { ...present.target, path: target.path } }
    : { siteId: row.site_id, target, key: row.ssh_private_key }
}

/** One line that names a target for people. */
export const targetName = (target: PublishTarget): string =>
  target.kind === 'folder'
    ? `the folder ${target.path}`
    : `${target.username}@${target.host}${target.port === 22 ? '' : `:${target.port}`}:${target.path}`

/** `check` throws when the work must stop, such as a run that has lost its lock; it runs before every operation. */
export async function openPlace(ctx: AppContext, place: Place, check: () => Promise<void>): Promise<UploadTarget> {
  await check()
  const target = await openTarget(place.target, {
    folderRoot: ctx.config.PUBLISH_FOLDER,
    allow: ctx.config.OUTBOUND_ALLOW,
    privateKey: () => {
      if (!place.key) throw badRequest('The site has no key.')
      return ctx.secrets.open(place.key, keyPurpose(place.siteId))
    },
  })
  const guarded =
    <A extends unknown[], R>(run: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      await check()
      return run(...args)
    }
  return {
    read: guarded((path) => target.read(path)),
    write: guarded((path, content) => target.write(path, content)),
    rename: guarded((from, to) => target.rename(from, to)),
    remove: guarded((path) => target.remove(path)),
    ...(target.removeEmptyFolder ? { removeEmptyFolder: guarded((path) => target.removeEmptyFolder!(path)) } : {}),
    close: () => target.close(),
  }
}

/**
 * Removes all files of the site, with the same order as an upload: pages first. Uploading nothing removes everything
 * the list on the target names; the list itself goes last.
 */
export async function emptyTarget(ctx: AppContext, target: UploadTarget, onStart?: () => void): Promise<number> {
  const { deleted } = await upload(target, [], null, { codec: fileListCodec(ctx), onProgress: () => onStart?.() })
  await target.remove(MANIFEST_PATH)
  return deleted
}

export interface CleanUpOptions {
  check: () => Promise<void>
  /** Also what failed a moment ago, for a person who asked for a run. */
  force: boolean
  /** Only targets inside or around the present one. */
  overlapping?: boolean
}

export interface CleanUpResult {
  cleaned: number
  /** What is still there, as sentences for the run. */
  problems: string[]
}

/** Removes the files at the earlier targets of a site. Call it with the site's lock. Failures are kept, not thrown. */
export async function cleanOldTargets(
  ctx: AppContext,
  site: SiteRow,
  { check, force, overlapping }: CleanUpOptions,
): Promise<CleanUpResult> {
  const result: CleanUpResult = { cleaned: 0, problems: [] }
  const present = placeOf(site)
  const rows = (await oldTargets(ctx.db, site.id)).filter(
    (row) => !overlapping || overlaps(row.target as unknown as PublishTarget, present.target),
  )
  for (const row of rows) {
    const place = placeOfOld(row, site)
    const { target } = place
    const stillThere = (reason: string) =>
      `Files of the site are still online at ${targetName(target)}, its earlier target, and could not be removed: ${reason}`
    if (!force && !due(row)) {
      result.problems.push(stillThere(row.error ?? ''))
      continue
    }
    try {
      const deleted = await removeFrom(ctx, place, site.target_used ? present : null, check)
      await ctx.transaction(actor, async (tx) => {
        await tx.db.deleteFrom('publish_old_targets').where('id', '=', row.id).execute()
        await tx.audit('publish.old_files_removed', { kind: 'publish_site', id: site.id }, { target, deleted })
      })
      result.cleaned += 1
    } catch (error) {
      await check()
      const { message } = explain(error)
      ctx.log.warn({ siteId: site.id, err: error }, 'The files at an earlier target could not be removed')
      result.problems.push(stillThere(message))
      await ctx.transaction(actor, async (tx) => {
        await tx.db
          .updateTable('publish_old_targets')
          .set((eb) => ({ attempts: eb('attempts', '+', 1), tried_at: new Date(), error: message }))
          .where('id', '=', row.id)
          .execute()
        await ctx.notifications.notify(tx, {
          kind: 'publish_failed',
          userIds: await activeAdmins(tx.db),
          pageId: null,
          excerpt: `${site.name}: ${stillThere(message)}`,
          dedupeKey: `publish_old_target:${row.id}`,
        })
      })
    }
  }
  return result
}

/**
 * Removes everything the site has put anywhere, for a site that is being deleted. Earlier targets go first: if one of
 * them cannot be reached, the site is still whole. `onStart` is called once files at the present target are gone.
 */
export async function removeEverything(
  ctx: AppContext,
  site: SiteRow,
  check: () => Promise<void>,
  onStart: () => void,
): Promise<void> {
  for (const row of await oldTargets(ctx.db, site.id)) {
    const place = placeOfOld(row, site)
    await removeFrom(ctx, place, null, check).catch((error: unknown) => {
      throw new PublishError(`${explain(error).message} This is about ${targetName(place.target)}, an earlier target.`)
    })
    await ctx.db.deleteFrom('publish_old_targets').where('id', '=', row.id).execute()
  }
  if (!site.target_used) return
  const target = await openPlace(ctx, placeOf(site), check)
  try {
    await emptyTarget(ctx, target, onStart)
  } finally {
    await target.close().catch(() => {})
  }
}

/** Empties `place`, unless it turns out to be the present target under another name. */
async function removeFrom(
  ctx: AppContext,
  place: Place,
  present: Place | null,
  check: () => Promise<void>,
): Promise<number> {
  const target = await openPlace(ctx, place, check)
  try {
    const list = await target.read(MANIFEST_PATH)
    // Every list is sealed with fresh random bytes: two equal ones are one file.
    if (list && present && (await hasList(ctx, present, list, check))) return 0
    return await emptyTarget(ctx, target)
  } finally {
    await target.close().catch(() => {})
  }
}

async function hasList(ctx: AppContext, place: Place, list: Uint8Array, check: () => Promise<void>): Promise<boolean> {
  const target = await openPlace(ctx, place, check)
  try {
    const own = await target.read(MANIFEST_PATH)
    return own !== null && Buffer.compare(Buffer.from(own), Buffer.from(list)) === 0
  } finally {
    await target.close().catch(() => {})
  }
}
