import {
  type CreatePage,
  type MovePage,
  PageCover,
  type PageKind,
  type PropertyValue,
  roleAtLeast,
  Title,
  type UpdatePage,
} from '@twigpage/schema/api'
import { sql } from 'kysely'
import type { z } from 'zod'
import type { Actor } from '../core/actor.ts'
import { nameOf } from '../core/audit-names.ts'
import type { AppContext } from '../core/context.ts'
import { badRequest, conflict, forbidden, notFound } from '../core/errors.ts'
import { newId, newIds } from '../core/ids.ts'
import { chunks } from '../core/lists.ts'
import type { PreparedDoc } from '../core/services.ts'
import type { Tx } from '../core/transaction.ts'
import type { Db, PageRow } from '../db/index.ts'
import {
  inheritedGrantsBecomeOwn,
  pageAccess,
  refreshAccessRoots,
  requirePage,
  requireSpace,
  rolesOnTargets,
  subtreeIds,
  visible,
} from '../permissions/index.ts'
import { rebuildLanguage } from '../search/language.ts'
import { initialContent, mentionsPeople } from './content.ts'
import { copying, keepSchemas, type Original, type PageCopies } from './copy.ts'
import { lockTree } from './lock.ts'
import { positionFor, positionsFor } from './positions.ts'

type Role = 'view' | 'comment' | 'edit' | 'full'

/** Input of `createPage`. Besides the API fields, other modules may create databases, templates and imported pages. */
export type NewPage = z.output<typeof CreatePage> & {
  kind?: PageKind
  /** Templates are children of a database and appear neither in the tree nor among the rows. */
  isTemplate?: boolean
  /** For importers: lets `GET /pages/by-source` find the page again. */
  source?: { system: string; id: string }
}

/** Within this time, title changes of the same person count as one change in `property_log`. */
const TITLE_BURST_MS = 60_000

async function loadPage(db: Db, id: string): Promise<PageRow> {
  return db.selectFrom('pages').selectAll().where('id', '=', id).executeTakeFirstOrThrow()
}

/** The parent of a new or moved page, after checking the role on it, or null for the top level of the space. */
async function targetParent(
  { db, actor }: Pick<Tx, 'db' | 'actor'>,
  spaceId: string,
  parentId: string | null,
): Promise<PageRow | null> {
  if (!parentId) {
    await requireSpace(db, actor, spaceId, 'edit')
    return null
  }
  const { page: parent } = await requirePage(db, actor, parentId, 'edit')
  if (parent.space_id !== spaceId) throw badRequest('The parent page belongs to another space.')
  return parent
}

/** True if any page of the list fails `role` for the actor. Checked in SQL like every other permission. */
async function anyWithout(db: Db, actor: Actor, pageIds: readonly string[], role: Role): Promise<boolean> {
  if (pageIds.length === 0) return false
  const { rows } = await sql<{ found: boolean }>`select exists (select 1 from pages
    where id = any(${pageIds as string[]}::uuid[]) and not (${visible(actor, role)})) as found`.execute(db)
  return rows[0]!.found
}

/** SQL condition: the column is one of `ids`. As one value, because a statement can only have 65,535 parameters. */
const among = (column: string, ids: readonly string[]) =>
  sql<boolean>`${sql.ref(column)} = any(${ids as string[]}::uuid[])`

/** What differs between pages that are created together. Everything else gets the default of its column. */
type PageValues = Pick<
  PageRow,
  'id' | 'space_id' | 'parent_id' | 'position' | 'database_id' | 'title' | 'access_root'
> &
  Partial<
    Pick<
      PageRow,
      | 'kind'
      | 'is_template'
      | 'icon'
      | 'cover'
      | 'full_width'
      | 'link_only'
      | 'restricted'
      | 'row_number'
      | 'properties'
      | 'source_system'
      | 'source_id'
    >
  >

/** Writes new pages as created by the actor. The caller has the lock of the tree and has checked everything. */
async function insertPages({ db, actor }: Pick<Tx, 'db' | 'actor'>, pages: readonly PageValues[]): Promise<void> {
  for (const part of chunks(pages)) {
    const column = <K extends keyof PageValues>(name: K, missing: PageValues[K] | null = null) =>
      part.map((page) => page[name] ?? missing)
    await sql`
      insert into pages (id, space_id, parent_id, position, kind, database_id, is_template, title, icon, cover,
        full_width, link_only, restricted, access_root, row_number, properties, source_system, source_id,
        created_by, created_by_agent, updated_by, updated_by_agent)
      select p.*, a.id, a.agent, a.id, a.agent
      from unnest(${column('id')}::uuid[], ${column('space_id')}::uuid[], ${column('parent_id')}::uuid[],
        ${column('position')}::text[], ${column('kind', 'page')}::text[], ${column('database_id')}::uuid[],
        ${column('is_template', false)}::boolean[], ${column('title')}::text[], ${column('icon')}::text[],
        ${column('cover')}::text[], ${column('full_width', false)}::boolean[], ${column('link_only', false)}::boolean[],
        ${column('restricted', false)}::boolean[], ${column('access_root')}::uuid[], ${column('row_number')}::bigint[],
        ${part.map((page) => JSON.stringify(page.properties ?? {}))}::jsonb[], ${column('source_system')}::text[],
        ${column('source_id')}::text[]) as p,
        (values (${actor.userId}::uuid, ${actor.agent}::boolean)) as a(id, agent)`.execute(db)
  }
}

/** The template of a new page. Whoever may create the page may also change it. */
async function templateOf({ db, actor }: Pick<Tx, 'db' | 'actor'>, templateId: string): Promise<Original> {
  return { ...(await requirePage(db, actor, templateId, 'view')).page, editable: true }
}

/** Creates a page in its own transaction. Its content from a template is prepared before that, see `copying`. */
export async function createPageNow(ctx: AppContext, actor: Actor, input: NewPage): Promise<PageRow> {
  const { templateId } = input
  if (!templateId) return ctx.transaction(actor, (tx) => createPage(tx, ctx, input))
  return copying(
    ctx,
    actor,
    async () => {
      await targetParent({ db: ctx.db, actor }, input.spaceId, input.parentId ?? null)
      return [await templateOf({ db: ctx.db, actor }, templateId)]
    },
    (tx, copies) => createPage(tx, ctx, input, copies),
    () => [input.id ?? newId()],
  )
}

/**
 * Creates a page with its document. Checks that the actor may edit the parent (or the space). Rows of a database get
 * their number and default values from the databases module. Kind `database` only creates the page: the databases
 * module adds its schema in the same transaction. A page from a template needs `copies`, see `createPageNow`.
 */
export async function createPage(tx: Tx, ctx: AppContext, input: NewPage, copies?: PageCopies): Promise<PageRow> {
  const { db, actor } = tx
  await lockTree(db)
  const parent = await targetParent(tx, input.spaceId, input.parentId ?? null)
  const databaseId = parent?.kind === 'database' ? parent.id : null
  const kind = input.kind ?? 'page'
  if (databaseId && kind === 'database') throw badRequest('A database cannot be a row of another database.')
  if (input.properties && !databaseId) throw badRequest('Only rows of a database have properties.')
  if (input.isTemplate && !databaseId) throw badRequest('Templates belong to a database.')
  if (input.templateId && (input.markdown !== undefined || input.blocks !== undefined))
    throw badRequest('Give either a template or content, not both.')
  const template = input.templateId ? await fromTemplate(tx, input.templateId, copies) : null

  const id = template?.id ?? input.id ?? newId()
  if (await db.selectFrom('pages').select('id').where('id', '=', id).executeTakeFirst())
    throw conflict('A page with this id exists already.')
  if (input.source) {
    const existing = await db
      .selectFrom('pages')
      .select('id')
      .where('source_system', '=', input.source.system)
      .where('source_id', '=', input.source.id)
      .executeTakeFirst()
    if (existing) throw conflict('A page from this source exists already.', { pageId: existing.id })
  }
  const position = await positionFor(db, { spaceId: input.spaceId, parentId: parent?.id ?? null }, input)
  await insertPages(tx, [
    {
      id,
      space_id: input.spaceId,
      parent_id: parent?.id ?? null,
      position,
      kind,
      database_id: databaseId,
      is_template: input.isTemplate ?? false,
      title: input.title,
      icon: template
        ? template.copies.adapted(template.page.id, input.icon ?? template.page.icon)
        : (input.icon ?? null),
      access_root: parent ? parent.access_root : input.spaceId,
      source_system: input.source?.system ?? null,
      source_id: input.source?.id ?? null,
    },
  ])

  if (template) await template.copies.write(tx)
  else {
    const content = initialContent(input)
    await ctx.docs.create(tx, id, content)
    // What an import brings was written elsewhere, long ago. Everything else is a message from its author.
    if (!input.source && actor.userId) {
      if (content.blocks || mentionsPeople(content.markdown ?? ''))
        await ctx.notifications.announceMentions(tx, id, content.blocks ?? null)
    } else if (content.blocks) await ctx.notifications.rememberMentions(tx, id, content.blocks)
  }
  if (databaseId) {
    await ctx.databases.initRow(tx, databaseId, id)
    if (template?.page.database_id === databaseId) {
      const properties = template.copies.adapted(template.page.id, template.page.properties)
      await sql`update pages set properties = properties || ${JSON.stringify(properties)}::jsonb
        where id = ${id}::uuid`.execute(db)
    }
    if (input.properties) await ctx.databases.changeProperties(tx, id, input.properties)
  }
  if (template) await template.copies.links(tx)
  await tx.emit('page.created', { pageId: id, spaceId: input.spaceId, parentId: parent?.id ?? null, databaseId })
  return loadPage(db, id)
}

/** The template as it is now, with its prepared copy and the id this copy has. */
async function fromTemplate(tx: Tx, templateId: string, copies: PageCopies | undefined) {
  if (!copies) throw new Error('A page from a template has to be prepared before the transaction')
  await keepSchemas(tx, [templateId])
  const page = await templateOf(tx, templateId)
  await copies.check(tx, [page])
  return { page, copies, id: copies.pages.get(page.id)! }
}

export interface NewDatabaseRow {
  title: string
  set: Record<string, PropertyValue>
}

/**
 * Creates many rows without content at the end of a database, as `createPage` would one by one, and returns their ids in
 * the order of the list. `docs` are as many empty documents from `ctx.docs.prepare`: everybody else who changes the tree
 * waits for this transaction, so it does only what needs the lock.
 */
export async function createRows(
  tx: Tx,
  ctx: AppContext,
  databaseId: string,
  rows: readonly NewDatabaseRow[],
  docs: readonly PreparedDoc[],
): Promise<string[]> {
  if (docs.length !== rows.length) throw new Error('Every row needs its document')
  if (rows.length === 0) return []
  await lockTree(tx.db)
  const { page: database } = await requirePage(tx.db, tx.actor, databaseId, 'edit')
  if (database.kind !== 'database') throw badRequest('Rows belong to a database.')
  const spaceId = database.space_id
  const positions = await positionsFor(tx.db, { spaceId, parentId: databaseId }, {}, rows.length)
  const { numbers, defaults } = await ctx.databases.newRows(tx, databaseId, rows.length)
  const ids = newIds(rows.length)
  const created = rows.map((row, i) => ({ ...row, id: ids[i]!, doc: docs[i]! }))
  await insertPages(
    tx,
    created.map(({ id, title }, i) => ({
      id,
      space_id: spaceId,
      parent_id: databaseId,
      position: positions[i]!,
      database_id: databaseId,
      title,
      access_root: database.access_root,
      row_number: numbers[i]!,
      properties: defaults,
    })),
  )
  await ctx.docs.createPrepared(
    tx,
    created.map(({ id, doc }) => ({ pageId: id, doc })),
  )
  await ctx.databases.changeRows(
    tx,
    databaseId,
    created
      .filter(({ set }) => Object.keys(set).length > 0)
      .map(({ id, set }) => ({ pageId: id, change: { set, add: {}, remove: {} } })),
  )
  await tx.emitMany(
    'page.created',
    created.map(({ id }) => ({ pageId: id, spaceId, parentId: databaseId, databaseId })),
  )
  return ids
}

async function logTitle(tx: Tx, pageId: string, oldTitle: string, newTitle: string): Promise<void> {
  const { db, actor } = tx
  const last = await db
    .selectFrom('property_log')
    .select(['id', 'actor_id', 'agent', 'at'])
    .where('page_id', '=', pageId)
    .where('field', '=', 'title')
    .orderBy('at', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (
    last &&
    last.actor_id === actor.userId &&
    last.agent === actor.agent &&
    Date.now() - last.at.getTime() < TITLE_BURST_MS
  ) {
    // One entry per editing burst: typing a title must not write one entry per letter.
    await db
      .updateTable('property_log')
      .set({ new_value: JSON.stringify(newTitle), at: new Date() })
      .where('id', '=', last.id)
      .execute()
    return
  }
  await db
    .insertInto('property_log')
    .values({
      id: newId(),
      page_id: pageId,
      field: 'title',
      field_name: 'Title',
      actor_id: actor.userId,
      agent: actor.agent,
      old_value: JSON.stringify(oldTitle),
      new_value: JSON.stringify(newTitle),
    })
    .execute()
}

const COLUMNS = {
  title: 'title',
  icon: 'icon',
  cover: 'cover',
  fullWidth: 'full_width',
  linkOnly: 'link_only',
} as const

/** Changes title and settings. Last write wins; the old title goes to `property_log`. */
export async function updatePage(tx: Tx, pageId: string, patch: UpdatePage): Promise<PageRow> {
  const { page } = await requirePage(tx.db, tx.actor, pageId, 'edit', { lock: true })
  // Imports and other modules call this without the route's schema; the cover rule must hold for them too.
  if (patch.cover && !PageCover.safeParse(patch.cover).success) throw badRequest('Not a valid cover.')
  const changes: Record<string, unknown> = {}
  const fields: string[] = []
  for (const [key, column] of Object.entries(COLUMNS) as [keyof UpdatePage, keyof PageRow][]) {
    if (patch[key] === undefined || patch[key] === page[column]) continue
    changes[column] = patch[key]
    fields.push(key)
  }
  if (fields.length === 0) return page
  if (patch.title !== undefined && patch.title !== page.title) await logTitle(tx, pageId, page.title, patch.title)
  await tx.db
    .updateTable('pages')
    .set({ ...changes, updated_at: new Date(), updated_by: tx.actor.userId, updated_by_agent: tx.actor.agent })
    .where('id', '=', pageId)
    .execute()
  await tx.emit('page.updated', { pageId, spaceId: page.space_id, parentId: page.parent_id, fields })
  return loadPage(tx.db, pageId)
}

/** True if `ancestorId` is `pageId` itself or lies above it. */
async function isAncestorOrSelf(db: Db, ancestorId: string, pageId: string): Promise<boolean> {
  const { rows } = await sql<{ found: boolean }>`
    with recursive up as (
      select id, parent_id from pages where id = ${pageId}::uuid
      union select p.id, p.parent_id from pages p join up on p.id = up.parent_id
    ) select exists (select 1 from up where id = ${ancestorId}::uuid) as found`.execute(db)
  return rows[0]!.found
}

/**
 * Moves a page with everything below it. Needs `edit` on the page and on the new parent, and `full` on the page if that
 * changes who can see it. Rows follow their database: moving into a database makes a row, moving out makes a page.
 */
export async function movePage(tx: Tx, ctx: AppContext, pageId: string, input: MovePage): Promise<PageRow> {
  const { db, actor } = tx
  await lockTree(db)
  const { page, role } = await requirePage(db, actor, pageId, 'edit', { lock: true })
  if (input.parentId === pageId) throw badRequest('A page cannot move below itself.')
  const parent = await targetParent(tx, input.spaceId, input.parentId)
  if (parent && (await isAncestorOrSelf(db, pageId, parent.id))) throw badRequest('A page cannot move below itself.')
  const databaseId = parent?.kind === 'database' ? parent.id : null
  if (databaseId && page.kind === 'database') throw badRequest('A database cannot be a row of another database.')
  if (page.is_template && databaseId !== page.database_id) throw badRequest('Templates stay in their database.')

  const accessRoot = page.restricted ? page.id : (parent?.access_root ?? input.spaceId)
  if (accessRoot !== page.access_root && role !== 'full')
    throw forbidden('Moving the page changes who can see it. That needs full access to the page.')
  const spaceChanged = input.spaceId !== page.space_id
  const ids = spaceChanged ? await subtreeIds(db, pageId) : [pageId]
  if (spaceChanged && (await anyWithout(db, actor, ids, 'edit')))
    throw forbidden('Some pages below this one cannot be changed by you, so it cannot move to another space.')

  const position = await positionFor(db, { spaceId: input.spaceId, parentId: parent?.id ?? null }, input, pageId)
  await db
    .updateTable('pages')
    .set({ parent_id: parent?.id ?? null, space_id: input.spaceId, database_id: databaseId, position })
    .where('id', '=', pageId)
    .execute()
  if (spaceChanged) {
    await db.updateTable('pages').set({ space_id: input.spaceId }).where(among('id', ids)).execute()
    const { rows } = await sql<{ same: boolean }>`
      select (select language from spaces where id = ${page.space_id}::uuid)
        = (select language from spaces where id = ${input.spaceId}::uuid) as same`.execute(db)
    if (!rows[0]!.same) await rebuildLanguage(ctx, tx, { pageId })
  }
  if (databaseId && databaseId !== page.database_id) await ctx.databases.initRow(tx, databaseId, pageId)
  await refreshAccessRoots(db, pageId)
  await tx.emit('page.moved', {
    pageId,
    spaceId: input.spaceId,
    parentId: parent?.id ?? null,
    oldSpaceId: page.space_id,
    oldParentId: page.parent_id,
  })
  if (accessRoot !== page.access_root)
    await tx.emit('access.changed', { targetIds: [page.access_root, accessRoot], userIds: null })
  return loadPage(db, pageId)
}

/** Puts the page and everything below it into the trash. Pages deleted before keep their own deletion. */
export async function trashPage(tx: Tx, ctx: AppContext, pageId: string): Promise<string[]> {
  const { db, actor } = tx
  await lockTree(db)
  const { page } = await requirePage(db, actor, pageId, 'edit', { lock: true })
  const ids = await subtreeIds(db, pageId, sql`deleted_at is null`)
  if (await anyWithout(db, actor, ids, 'edit'))
    throw forbidden('Some pages below this one cannot be changed by you, so it cannot be deleted.')
  await db
    .updateTable('pages')
    .set({ deleted_at: new Date(), deleted_by: actor.userId, deleted_root: pageId })
    .where(among('id', ids))
    .execute()
  await tx.emit('page.deleted', { pageId, spaceId: page.space_id, parentId: page.parent_id, pageIds: ids })
  await tx.audit(
    'page.deleted',
    { kind: 'page', id: pageId },
    {
      name: page.title,
      kind: page.kind,
      pages: ids.length,
      spaceId: page.space_id,
      space: await nameOf(db, 'space', page.space_id),
    },
  )
  tx.afterCommit(() => void disconnect(ctx, ids, 'deleted'))
  return ids
}

function disconnect(ctx: AppContext, ids: readonly string[], reason: 'deleted' | 'access'): Promise<void> {
  return ctx.docs
    .disconnect(ids, reason)
    .catch((error: unknown) => ctx.log.error({ err: error }, 'Could not end the connections to deleted pages'))
}

/** The page and everything below it that was deleted together with it. */
async function deletedTogether(db: Db, pageId: string, deletedRoot: string): Promise<string[]> {
  // The tree is followed here, not in SQL: right after thousands of pages were deleted, PostgreSQL does not know yet how
  // many there are, and it would read all of them again for each one.
  const { rows } = await sql<{ id: string; parent_id: string | null }>`
    select id, parent_id from pages where deleted_root = ${deletedRoot}::uuid and deleted_at is not null`.execute(db)
  const children = Map.groupBy(rows, (row) => row.parent_id)
  const ids = [pageId]
  for (const id of ids) for (const child of children.get(id) ?? []) ids.push(child.id)
  return ids
}

/**
 * Takes a page out of the trash, with everything that was deleted together with it. It returns to its old place, or
 * to the top level of the space if the parent is gone. There it is never seen by more people than before: if it had its
 * access from a page above it, that access becomes its own.
 */
export async function restorePage(tx: Tx, pageId: string): Promise<string[]> {
  const { db, actor } = tx
  await lockTree(db)
  const { page } = await requirePage(db, actor, pageId, 'edit', { lock: true, allowDeleted: true })
  if (!page.deleted_at || !page.deleted_root) throw badRequest('The page is not in the trash.')
  const ids = await deletedTogether(db, pageId, page.deleted_root)
  const parent = page.parent_id
    ? await db.selectFrom('pages').select(['id', 'deleted_at']).where('id', '=', page.parent_id).executeTakeFirst()
    : undefined
  const parentGone = page.parent_id !== null && (!parent || parent.deleted_at !== null)
  await db
    .updateTable('pages')
    .set({ deleted_at: null, deleted_by: null, deleted_root: null })
    .where(among('id', ids))
    .execute()
  if (parentGone) {
    await requireSpace(db, actor, page.space_id, 'edit')
    await inheritedGrantsBecomeOwn(tx, pageId)
    const position = await positionFor(db, { spaceId: page.space_id, parentId: null }, {}, pageId)
    await db
      .updateTable('pages')
      // Templates only show up in their database. Without it the page would be nowhere.
      .set({ parent_id: null, database_id: null, is_template: false, position })
      .where('id', '=', pageId)
      .execute()
  }
  const restored = await loadPage(db, pageId)
  await tx.emit('page.restored', {
    pageId,
    spaceId: restored.space_id,
    parentId: restored.parent_id,
    pageIds: ids,
  })
  await tx.audit(
    'page.restored',
    { kind: 'page', id: pageId },
    {
      name: restored.title,
      pages: ids.length,
      spaceId: restored.space_id,
      space: await nameOf(db, 'space', restored.space_id),
    },
  )
  return ids
}

/**
 * Deletes a page from the trash for good, with everything below it: versions, comments and the property log go with
 * the rows; files go to another page that uses them, or wait for the clean-up. The audit log keeps that it happened,
 * with the page's title, but without its content.
 */
export async function purgePage(tx: Tx, ctx: AppContext, pageId: string): Promise<string[]> {
  const { db, actor } = tx
  await lockTree(db)
  const page = await db.selectFrom('pages').selectAll().where('id', '=', pageId).forUpdate().executeTakeFirst()
  if (!page) throw notFound()
  // Only administrators, and they need no grant. Versions, files and log entries go with the page, so full access to it
  // is not enough. Everybody else learns only then that the page exists if they may see it.
  if (!(actor.isAdmin && actor.scope === 'write')) {
    await requirePage(db, actor, pageId, 'view', { allowDeleted: true })
    throw forbidden('Only administrators can delete a page for good.')
  }
  if (!page.deleted_at) throw badRequest('Only pages in the trash can be deleted for good.')
  const ids = await subtreeIds(db, pageId)
  const live = await db
    .selectFrom('pages')
    .select('id')
    .where(among('id', ids))
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (live) throw conflict('A page below this one is not in the trash.')
  const site = await db.selectFrom('publish_sites').select('id').where(among('root_page_id', ids)).executeTakeFirst()
  if (site) throw conflict('The page is the start page of a published site. Remove the site first.')
  const space = await nameOf(db, 'space', page.space_id)
  await removePages(tx, ctx, ids)
  ctx.files.adopt(tx)
  // The page is gone by now, so its title comes from the row read above.
  await tx.audit(
    'page.purged',
    { kind: 'page', id: pageId },
    { name: page.title, kind: page.kind, pages: ids.length, spaceId: page.space_id, space },
  )
  tx.afterCommit(() => void disconnect(ctx, ids, 'deleted'))
  return ids
}

/**
 * Removes pages for good, without any check. No page below them may stay. Call `ctx.files.adopt` after the last ones:
 * other pages may use their files.
 */
export async function removePages(tx: Tx, ctx: AppContext, ids: readonly string[]): Promise<void> {
  await ctx.files.release(tx, ids)
  await tx.db.deleteFrom('grants').where(among('target_id', ids)).execute()
  await tx.db.deleteFrom('pages').where(among('id', ids)).execute()
  await tx.emit('page.purged', { pageIds: [...ids] })
}

const MAX_TITLE = Title.maxLength ?? 2000

/** A longer title than the API allows would make every answer that contains the page fail, the whole tree included. */
function copyTitle(title: string): string {
  const suffix = ' (copy)'
  // Cut between characters: half of an emoji is no valid text.
  const kept = title.slice(0, MAX_TITLE - suffix.length).replace(/[\uD800-\uDBFF]$/, '')
  return `${kept}${suffix}`.trim()
}

/**
 * The pages a copy of `pageId` consists of, each one after its parent, and the new access root of the copy. Checks that
 * the copy may go next to the original.
 */
async function pagesToCopy(
  { db, actor }: Pick<Tx, 'db' | 'actor'>,
  pageId: string,
  withChildren: boolean,
): Promise<{ originals: Original[]; accessRoot: string }> {
  const { page: source } = await requirePage(db, actor, pageId, 'view')
  const parent = source.parent_id ? await pageAccess(db, actor, source.parent_id) : null
  if (source.parent_id && parent?.role !== 'edit' && parent?.role !== 'full')
    throw forbidden('You cannot add pages next to this one.')
  if (!source.parent_id) await requireSpace(db, actor, source.space_id, 'edit')

  // Templates belong to their database: they and what is below them come along even when its rows do not.
  const ids = await subtreeIds(
    db,
    source.id,
    sql`deleted_at is null and ${visible(actor, 'view', 'pages.access_root')}
      and (${withChildren} or is_template or parent_id <> ${source.id}::uuid)`,
  )
  const { rows } = await sql<PageRow>`
    select * from pages where id = any(${ids}::uuid[]) order by position, id`.execute(db)
  const children = Map.groupBy(rows, (row) => row.parent_id)
  const ordered = rows.filter((row) => row.id === source.id)
  for (const row of ordered) for (const child of children.get(row.id) ?? []) ordered.push(child)

  // Copies inherit from the copy of their parent. Those with their own grants get the grants of the original.
  const own = await rolesOnTargets(
    db,
    actor,
    ordered.filter((row) => row.restricted).map((row) => row.id),
  )
  const editable = new Map<string, boolean>()
  const originals = ordered.map((row) => {
    const may = row.restricted
      ? roleAtLeast(own.get(row.id) ?? null, 'edit')
      : (editable.get(row.parent_id ?? '') ?? true)
    editable.set(row.id, may)
    return { ...row, editable: may }
  })
  return { originals, accessRoot: parent?.page.access_root ?? source.space_id }
}

/** Copies a page in its own transaction. Everything that takes long is done before it, see `copying`. */
export async function duplicatePage(
  ctx: AppContext,
  actor: Actor,
  pageId: string,
  withChildren: boolean,
): Promise<PageRow> {
  return copying(
    ctx,
    actor,
    async () => (await pagesToCopy({ db: ctx.db, actor }, pageId, withChildren)).originals,
    (tx, copies) => copyPages(tx, ctx, pageId, withChildren, copies),
  )
}

interface CopiedRow {
  id: string
  template: boolean
  properties: Record<string, unknown>
}

/** Gives copied rows their numbers, and the default values where the original has none. Templates get no number. */
async function initCopies(tx: Tx, ctx: AppContext, databaseId: string, rows: readonly CopiedRow[]): Promise<void> {
  const counted = rows.filter((row) => !row.template).length
  const { numbers, defaults } = await ctx.databases.newRows(tx, databaseId, counted)
  let used = 0
  const values = rows.map((row) => ({
    id: row.id,
    number: row.template ? null : numbers[used++]!,
    properties: JSON.stringify({ ...defaults, ...row.properties }),
  }))
  for (const part of chunks(values))
    await sql`update pages p set row_number = v.number, properties = v.properties
      from unnest(${part.map((row) => row.id)}::uuid[], ${part.map((row) => row.number)}::bigint[],
        ${part.map((row) => row.properties)}::jsonb[]) as v(id, number, properties)
      where p.id = v.id`.execute(tx.db)
}

/**
 * Copies a page, and with `withChildren` everything below it that the actor can see. The copy goes right after the
 * original. Pages with their own grants keep them, so a copy never shows more than the original. The templates of a
 * copied database always come along.
 */
async function copyPages(
  tx: Tx,
  ctx: AppContext,
  pageId: string,
  withChildren: boolean,
  copies: PageCopies,
): Promise<PageRow> {
  const { db, actor } = tx
  await lockTree(db)
  await keepSchemas(tx, [...copies.pages.keys()])
  const { originals, accessRoot } = await pagesToCopy(tx, pageId, withChildren)
  await copies.check(tx, originals)
  const [top] = originals
  const position = await positionFor(db, { spaceId: top!.space_id, parentId: top!.parent_id }, { after: top!.id })
  const roots = new Map<string, string>()
  const pages = originals.map((row) => {
    const id = copies.pages.get(row.id)!
    const parentId = row === top ? row.parent_id : copies.pages.get(row.parent_id!)!
    const root = row.restricted ? id : row === top ? accessRoot : roots.get(parentId!)!
    roots.set(id, root)
    return {
      id,
      space_id: row.space_id,
      parent_id: parentId,
      position: row === top ? position : row.position,
      kind: row.kind,
      database_id: row.database_id && (copies.pages.get(row.database_id) ?? row.database_id),
      is_template: row.is_template,
      title: row === top ? copyTitle(row.title) : row.title,
      icon: copies.adapted(row.id, row.icon),
      cover: copies.adapted(row.id, row.cover),
      full_width: row.full_width,
      link_only: row.link_only,
      restricted: row.restricted,
      access_root: root,
    }
  })
  await insertPages(tx, pages)
  const restricted = originals.filter((row) => row.restricted).map((row) => row.id)
  if (restricted.length > 0)
    await sql`insert into grants (target_id, subject_kind, subject_id, role, created_by)
      select c.copy, g.subject_kind, g.subject_id, g.role, ${actor.userId}::uuid
      from unnest(${restricted}::uuid[], ${restricted.map((id) => copies.pages.get(id)!)}::uuid[]) as c(original, copy)
      join grants g on g.target_id = c.original`.execute(db)
  for (const row of originals)
    if (row.kind === 'database') await ctx.databases.copySchema(tx, row.id, copies.pages.get(row.id)!)
  await copies.write(tx)
  const rows = originals.flatMap((row, i) => {
    const { id, database_id: databaseId } = pages[i]!
    return databaseId
      ? [{ databaseId, id, template: row.is_template, properties: copies.adapted(row.id, row.properties) }]
      : []
  })
  for (const [databaseId, ofDatabase] of Map.groupBy(rows, (row) => row.databaseId))
    await initCopies(tx, ctx, databaseId, ofDatabase)
  await copies.links(tx)
  await tx.emitMany(
    'page.created',
    pages.map((page) => ({
      pageId: page.id,
      spaceId: page.space_id,
      parentId: page.parent_id,
      databaseId: page.database_id,
    })),
  )
  return loadPage(db, copies.pages.get(top!.id)!)
}
