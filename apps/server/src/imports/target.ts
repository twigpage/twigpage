import {
  type FileInput,
  type ImportBlock,
  type ImportedItem,
  type ImportTarget,
  type NewNode,
  type NewRow,
  type PageMeta,
  type Problem,
  type PropertyInput,
  type SavedProperty,
  TargetRefusal,
  type VerificationInput,
} from '@twigpage/importers'
import { PropertyDefinition, type PropertyValue } from '@twigpage/schema/api'
import type { TwigpagePartialBlock } from '@twigpage/schema/editor'
import { generateNKeysBetween } from 'fractional-indexing'
import { sql } from 'kysely'
import type { Actor } from '../core/actor.ts'
import type { AppContext } from '../core/context.ts'
import { AppError } from '../core/errors.ts'
import type { Tx } from '../core/transaction.ts'
import { createProperty, deleteProperty, lockSchemas, updateProperty } from '../databases/index.ts'
import type { PageRow, PropertyRow } from '../db/index.ts'
import { createPage, setPositions, updatePage } from '../pages/index.ts'
import { lockTree } from '../pages/lock.ts'
import { setPageGrants, takeGrantsOf } from '../permissions/index.ts'

export interface TargetScope {
  ctx: AppContext
  /** The system actor of the import: it passes permission checks, and its changes notify nobody. */
  actor: Actor
  /** The administrator who started the import. */
  startedBy: string
  /** Name of the source system, stored with every object. */
  system: string
  spaceId: string
  /** Page the import goes below; null for the top level of the space. */
  parentId: string | null
}

type Kind = ImportedItem['kind']

/** Where a new page goes. */
interface Place {
  spaceId: string
  parentId: string | null
  /**
   * The space or page that decides who may see the place where the page belongs. Null: the page there was deleted for
   * good, and nobody can say it any more.
   */
  access: string | null
}

/**
 * The import target on the server's own functions: pages, databases, documents and files are created and changed the
 * way the API does it, so every rule of those modules applies. Objects are found again by their source id
 * (`pages.source_id`, and `import_items` for properties). Whether somebody changed a page here since its import is
 * decided by its `updated_at` and document revision, which the import records when it finishes.
 */
export class ServerTarget implements ImportTarget {
  readonly #scope: TargetScope
  #report: ((problem: Problem) => void) | null = null

  constructor(scope: TargetScope) {
    this.#scope = scope
  }

  get #ctx(): AppContext {
    return this.#scope.ctx
  }

  #tx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
    return this.#ctx.transaction(this.#scope.actor, fn)
  }

  async find(sourceId: string): Promise<ImportedItem | null> {
    const page = await this.#ctx.db
      .selectFrom('pages')
      .select(['id', 'kind', 'database_id'])
      .where('source_system', '=', this.#scope.system)
      .where('source_id', '=', sourceId)
      .executeTakeFirst()
    if (!page) return null
    // Edits in open editors count as well, so they are saved first.
    await this.#ctx.docs.flush(page.id)
    const row = await this.#ctx.db
      .selectFrom('pages')
      .innerJoin('spaces', 'spaces.id', 'pages.space_id')
      .leftJoin('page_docs', 'page_docs.page_id', 'pages.id')
      .leftJoin('import_items', (join) =>
        join
          .onRef('import_items.page_id', '=', 'pages.id')
          .on('import_items.kind', '=', 'page')
          .on('import_items.source_system', '=', this.#scope.system),
      )
      .select([
        'pages.updated_at',
        sql<boolean>`pages.deleted_at is not null or spaces.deleted_at is not null`.as('in_trash'),
        'page_docs.revision',
        'import_items.source_edited_at',
        'import_items.imported_updated_at',
        'import_items.imported_revision',
      ])
      .where('pages.id', '=', page.id)
      .executeTakeFirstOrThrow()
    const kind: Kind = page.kind === 'database' ? 'database' : page.database_id ? 'row' : 'page'
    const sourceEditedAt = row.source_edited_at ?? null
    // A page put into the trash here counts as changed: the import must not bring it back or write into it. The pages of
    // a deleted space are treated the same way.
    const inTrash = row.in_trash
    const changedLocally =
      inTrash ||
      (sourceEditedAt !== null &&
        (row.updated_at.getTime() !== row.imported_updated_at?.getTime() ||
          (row.revision ?? null) !== row.imported_revision))
    return { id: page.id, kind, sourceEditedAt, changedLocally, inTrash }
  }

  async importedPages(): Promise<string[]> {
    const rows = await this.#ctx.db
      .selectFrom('pages')
      .select('source_id')
      .where('source_system', '=', this.#scope.system)
      .where('kind', '=', 'page')
      .where('database_id', 'is', null)
      .execute()
    return rows.flatMap((row) => (row.source_id ? [row.source_id] : []))
  }

  createPage(input: NewNode): Promise<string> {
    return this.#create(input, { kind: 'page' })
  }

  createDatabase(input: NewNode): Promise<string> {
    return this.#create(input, { kind: 'database' })
  }

  async createRow(databaseId: string, input: NewRow): Promise<string> {
    return this.#create({ ...input, parentId: databaseId }, { kind: 'page', template: input.template, row: input })
  }

  async #create(
    input: NewNode,
    options: { kind: 'page' | 'database'; template?: boolean; row?: NewRow },
  ): Promise<string> {
    const { system } = this.#scope
    return this.#tx(async (tx) => {
      // Before looking for the place: nobody may put it into the trash until the page is there.
      await lockTree(tx.db)
      const wanted = input.parentId ?? this.#scope.parentId
      const place = options.row ? await this.#databaseOfRow(tx, input.parentId) : await this.#reachablePlace(tx, wanted)
      const page = await createPage(tx, this.#ctx, {
        spaceId: place.spaceId,
        parentId: place.parentId,
        title: input.title,
        icon: input.icon,
        kind: options.kind,
        ...(options.template ? { isTemplate: true } : {}),
        source: { system, id: input.sourceId },
      })
      if (!options.row && place.parentId !== wanted) {
        const permissions = await this.#keepAccess(tx, page, place.access)
        this.#report?.({
          kind: 'placed_elsewhere',
          pageId: page.id,
          sourceUrl: input.sourceUrl,
          text: `"${input.title}" was placed elsewhere: its parent is in the trash here or was deleted.${permissions}`,
        })
      }
      if (options.kind === 'database') await this.#ctx.databases.create(tx, page.id)
      if (input.cover) await updatePage(tx, page.id, { cover: input.cover })
      if (input.createdAt || input.createdBy)
        await tx.db
          .updateTable('pages')
          .set({
            ...(input.createdAt ? { created_at: input.createdAt } : {}),
            ...(input.createdBy ? { created_by: input.createdBy } : {}),
          })
          .where('id', '=', page.id)
          .execute()
      const rowNumber = options.row?.rowNumber ?? null
      if (rowNumber !== null && !options.template && page.database_id)
        await takeRowNumber(tx, page.database_id, page.id, rowNumber)
      await tx.db
        .insertInto('import_items')
        .values({
          source_system: system,
          kind: 'page',
          source_id: input.sourceId,
          page_id: page.id,
          source_updated_at: input.updatedAt,
          source_updated_by: input.updatedBy,
        })
        .execute()
      if (input.aliases?.length)
        await tx.db
          .insertInto('import_items')
          .values(
            input.aliases.map((id) => ({
              source_system: system,
              kind: 'alias' as const,
              source_id: id,
              page_id: page.id,
            })),
          )
          .onConflict((oc) => oc.columns(['source_system', 'kind', 'source_id']).doUpdateSet({ page_id: page.id }))
          .execute()
      return page.id
    })
  }

  setReporter(report: (problem: Problem) => void): void {
    this.#report = report
  }

  /**
   * Where a new page can go: its parent, or when that is in the trash (or gone), the nearest ancestor that is not,
   * then the import's own target page, then the top of the space. A page cannot become a child of a database (it
   * would turn into a row), so databases are passed over. Pages moved to another space here take their children along.
   * The pages of a deleted space are as good as in the trash.
   */
  async #reachablePlace(tx: Tx, wanted: string | null): Promise<Place> {
    let access = wanted ? null : this.#scope.spaceId
    for (const start of [wanted, this.#scope.parentId]) {
      const seen = new Set<string>()
      for (let id = start; id && !seen.has(id); ) {
        seen.add(id)
        const page = await tx.db
          .selectFrom('pages')
          .innerJoin('spaces', 'spaces.id', 'pages.space_id')
          .select(['pages.parent_id', 'pages.space_id', 'pages.access_root', 'pages.kind'])
          .select(sql<boolean>`pages.deleted_at is not null or spaces.deleted_at is not null`.as('gone'))
          .where('pages.id', '=', id)
          .executeTakeFirst()
        if (!page) break
        if (id === wanted) access = page.access_root
        if (!page.gone && page.kind !== 'database') return { spaceId: page.space_id, parentId: id, access }
        id = page.parent_id
      }
    }
    return { spaceId: this.#scope.spaceId, parentId: null, access }
  }

  /**
   * A page that could not go where it belongs is seen by the same people as there, whoever sees its new place. Returns
   * a sentence for the report if that takes permissions of its own.
   */
  async #keepAccess(tx: Tx, page: PageRow, access: string | null): Promise<string> {
    if (access === page.access_root) return ''
    if (access) {
      await takeGrantsOf(tx, page.id, access)
      return ' It has the permissions it would have had there as its own.'
    }
    await setPageGrants(tx, page.id, [{ subject: { kind: 'user', id: this.#scope.startedBy }, role: 'full' }])
    return ' Nobody can say any more who could see that place. Only whoever started the import can see it.'
  }

  /** A row needs its database; one in the trash takes no new rows (the importer leaves such databases alone). */
  async #databaseOfRow(tx: Tx, databaseId: string | null): Promise<Place> {
    const database = databaseId
      ? await tx.db
          .selectFrom('pages')
          .innerJoin('spaces', 'spaces.id', 'pages.space_id')
          .select(['pages.space_id', 'pages.access_root'])
          .where('pages.id', '=', databaseId)
          .where('pages.deleted_at', 'is', null)
          .where('spaces.deleted_at', 'is', null)
          .executeTakeFirst()
      : undefined
    if (!databaseId || !database) throw new TargetRefusal('The database of the row is in the trash here.')
    return { spaceId: database.space_id, parentId: databaseId, access: database.access_root }
  }

  async updatePage(pageId: string, meta: Partial<PageMeta>): Promise<void> {
    await this.#tx(async (tx) => {
      const patch = {
        ...(meta.title !== undefined ? { title: meta.title } : {}),
        ...(meta.icon !== undefined ? { icon: meta.icon } : {}),
        ...(meta.cover !== undefined ? { cover: meta.cover } : {}),
      }
      if (Object.keys(patch).length) await updatePage(tx, pageId, patch)
      if (meta.createdAt || meta.createdBy !== undefined)
        await tx.db
          .updateTable('pages')
          .set({
            ...(meta.createdAt ? { created_at: meta.createdAt } : {}),
            ...(meta.createdBy !== undefined ? { created_by: meta.createdBy } : {}),
          })
          .where('id', '=', pageId)
          .execute()
      if (meta.updatedAt !== undefined || meta.updatedBy !== undefined)
        await tx.db
          .updateTable('import_items')
          .set({
            ...(meta.updatedAt !== undefined ? { source_updated_at: meta.updatedAt } : {}),
            ...(meta.updatedBy !== undefined ? { source_updated_by: meta.updatedBy } : {}),
          })
          .where('page_id', '=', pageId)
          .where('kind', '=', 'page')
          .execute()
    })
  }

  async saveProperty(databaseId: string, input: PropertyInput): Promise<SavedProperty> {
    return this.#tx(async (tx) => {
      const { definition, inverse } = input
      const otherSide = definition.type === 'relation' && inverse ? definition.config.databaseId : databaseId
      await lockSchemas(tx, [databaseId, otherSide])
      const current = await this.#importedProperty(tx, databaseId, input.sourceId)
      const wanted = PropertyDefinition.parse(input.definition)
      if (current) return this.#updateProperty(tx, databaseId, current, input, wanted)
      return this.#createProperty(tx, databaseId, input, wanted)
    })
  }

  async #importedProperty(tx: Tx, databaseId: string, sourceId: string): Promise<PropertyRow | null> {
    const item = await tx.db
      .selectFrom('import_items')
      .innerJoin('properties', (join) =>
        join
          .onRef('properties.database_id', '=', 'import_items.page_id')
          .onRef('properties.id', '=', 'import_items.property_id'),
      )
      .selectAll('properties')
      .where('import_items.source_system', '=', this.#scope.system)
      .where('import_items.kind', '=', 'property')
      .where('import_items.source_id', '=', propertyKey(databaseId, sourceId))
      .where('properties.deleted_at', 'is', null)
      .executeTakeFirst()
    return item ?? null
  }

  async #updateProperty(
    tx: Tx,
    databaseId: string,
    current: PropertyRow,
    input: PropertyInput,
    wanted: PropertyDefinition,
  ): Promise<SavedProperty> {
    const stored = PropertyDefinition.parse({ type: current.type, config: current.config })
    const inverseId = stored.type === 'relation' ? (stored.config.inverseId ?? null) : null
    // The other side of a two-way relation exists already; the importer does not know its local id.
    const definition: PropertyDefinition =
      wanted.type === 'relation' && stored.type === 'relation'
        ? { ...wanted, config: { ...wanted.config, inverseId } }
        : wanted
    const name = current.name === input.name ? current.name : await freeName(tx, databaseId, input.name, current.id)
    const same =
      canonical(definition) === canonical(stored) &&
      (current.description ?? null) === input.description &&
      name === current.name
    if (!same)
      await updateProperty(tx, databaseId, current.id, {
        name,
        description: input.description,
        definition,
        // The source decides: values that do not fit a changed type are dropped, as after a person's confirmation.
        confirmLoss: true,
      })
    return { id: current.id, inverseId }
  }

  async #createProperty(
    tx: Tx,
    databaseId: string,
    input: PropertyInput,
    wanted: PropertyDefinition,
  ): Promise<SavedProperty> {
    const name = await freeName(tx, databaseId, input.name, null)
    let inverseName: string | undefined
    let otherDatabase: string | null = null
    if (wanted.type === 'relation' && input.inverse) {
      otherDatabase = wanted.config.databaseId
      // If the other side was imported before (and this side was deleted here), the relation stays one-way.
      let before = await this.#importedProperty(tx, otherDatabase, input.inverse.sourceId)
      if (before && before.type !== 'relation') {
        // The other side was imported as a snapshot while this database was missing. The real relation replaces it;
        // the snapshot goes to the deleted properties, where it can be restored.
        await deleteProperty(tx, otherDatabase, before.id)
        before = null
      }
      if (!before) {
        inverseName = await freeName(tx, otherDatabase, input.inverse.name, null)
        if (otherDatabase === databaseId && inverseName.toLowerCase() === name.toLowerCase())
          inverseName = `${inverseName} (2)`
      }
    }
    const definition: PropertyDefinition =
      wanted.type === 'relation' ? { ...wanted, config: { ...wanted.config, inverseId: null } } : wanted
    const prop = await createProperty(tx, databaseId, {
      ...definition,
      name,
      description: input.description,
      ...(inverseName !== undefined ? { inverseName } : {}),
    })
    await this.#remember(tx, databaseId, input.sourceId, prop.id)
    const inverseId = prop.def.type === 'relation' ? (prop.def.config.inverseId ?? null) : null
    if (inverseId && otherDatabase && input.inverse)
      await this.#remember(tx, otherDatabase, input.inverse.sourceId, inverseId)
    return { id: prop.id, inverseId }
  }

  async #remember(tx: Tx, databaseId: string, sourceId: string, propertyId: string): Promise<void> {
    const values = { page_id: databaseId, property_id: propertyId }
    await tx.db
      .insertInto('import_items')
      .values({
        source_system: this.#scope.system,
        kind: 'property',
        source_id: propertyKey(databaseId, sourceId),
        ...values,
      })
      .onConflict((oc) => oc.columns(['source_system', 'kind', 'source_id']).doUpdateSet(values))
      .execute()
  }

  async setValues(pageId: string, values: Record<string, PropertyValue>): Promise<void> {
    await refusable(() =>
      this.#tx((tx) => this.#ctx.databases.changeProperties(tx, pageId, { set: values, add: {}, remove: {} })),
    )
  }

  async setRelations(pageId: string, propertyId: string, targetPageIds: readonly string[]): Promise<void> {
    await refusable(() =>
      this.#tx((tx) =>
        this.#ctx.databases.changeProperties(tx, pageId, {
          set: { [propertyId]: [...targetPageIds] },
          add: {},
          remove: {},
        }),
      ),
    )
  }

  async setVerification(pageId: string, verification: VerificationInput | null): Promise<void> {
    await this.#tx(async (tx) => {
      const existing = await tx.db
        .selectFrom('verifications')
        .selectAll()
        .where('page_id', '=', pageId)
        .executeTakeFirst()
      const wanted =
        verification && (verification.state !== 'unverified' || verification.verifiedBy)
          ? {
              owner_id: verification.verifiedBy,
              verified_by: verification.state === 'unverified' ? null : verification.verifiedBy,
              verified_at: verification.state === 'unverified' ? null : toDate(verification.verifiedAt),
              expires_at: verification.state === 'unverified' ? null : toDate(verification.expiresAt),
            }
          : null
      const same = existing
        ? wanted !== null &&
          existing.owner_id === wanted.owner_id &&
          existing.verified_by === wanted.verified_by &&
          existing.verified_at?.getTime() === wanted.verified_at?.getTime() &&
          existing.expires_at?.getTime() === wanted.expires_at?.getTime()
        : wanted === null
      if (same) return
      if (wanted === null) await tx.db.deleteFrom('verifications').where('page_id', '=', pageId).execute()
      else
        await tx.db
          .insertInto('verifications')
          .values({ page_id: pageId, ...wanted, reminded_at: null })
          .onConflict((oc) => oc.column('page_id').doUpdateSet({ ...wanted, reminded_at: null }))
          .execute()
      const page = await tx.db
        .selectFrom('pages')
        .select(['space_id', 'parent_id'])
        .where('id', '=', pageId)
        .executeTakeFirstOrThrow()
      await tx.emit('page.updated', {
        pageId,
        spaceId: page.space_id,
        parentId: page.parent_id,
        fields: ['verification'],
      })
    })
  }

  async setDefaultTemplate(databaseId: string, templatePageId: string | null): Promise<void> {
    await this.#tx(async (tx) => {
      const changed = await tx.db
        .updateTable('databases')
        .set({ default_template_id: templatePageId })
        .where('page_id', '=', databaseId)
        .where(sql<boolean>`default_template_id is distinct from ${templatePageId}::uuid`)
        .executeTakeFirst()
      if (changed.numUpdatedRows > 0n) await tx.emit('database.changed', { databaseId })
    })
  }

  async storeFile(pageId: string, input: FileInput): Promise<string> {
    const info = await this.#ctx.files.store(this.#scope.actor, {
      pageId,
      name: input.name,
      mime: input.mime,
      body: Buffer.from(input.body),
      sourceId: input.sourceId,
    })
    return info.id
  }

  async readContent(pageId: string): Promise<ImportBlock[]> {
    // Stored documents are a superset of what importers write; the link pass only looks at types, links and children.
    return (await this.#ctx.docs.blocks(pageId)) as unknown as ImportBlock[]
  }

  async writeContent(pageId: string, blocks: readonly ImportBlock[]): Promise<void> {
    const item = await this.#ctx.db
      .selectFrom('import_items')
      .select('source_edited_at')
      .where('page_id', '=', pageId)
      .where('kind', '=', 'page')
      .executeTakeFirst()
    // A page imported before keeps its old content as a version; a new one has nothing worth keeping.
    const versionBefore = item?.source_edited_at ? 'before_import' : null
    // The document service checks every block against the editor schema before it stores anything.
    const partial = blocks as unknown as readonly TwigpagePartialBlock[]
    await this.#ctx.docs.replaceAll(this.#scope.actor, pageId, partial, versionBefore)
  }

  async arrangeChildren(parentId: string | null, childIds: readonly string[]): Promise<void> {
    const parent = parentId ?? this.#scope.parentId
    await this.#tx(async (tx) => {
      await lockTree(tx.db)
      // A parent may have been moved to another space here; its children are wherever it is.
      const spaceId = parent
        ? (await tx.db.selectFrom('pages').select('space_id').where('id', '=', parent).executeTakeFirst())?.space_id
        : this.#scope.spaceId
      // Deleted for good in the meantime, with everything below it.
      if (!spaceId) return
      let query = tx.db
        .selectFrom('pages')
        .select(['id'])
        .where('space_id', '=', spaceId)
        .where('deleted_at', 'is', null)
        .orderBy(sql`position collate "C"`)
        .orderBy('id')
      query = parent === null ? query.where('parent_id', 'is', null) : query.where('parent_id', '=', parent)
      const current = (await query.execute()).map((row) => row.id)
      const known = new Set(current)
      const wanted = childIds.filter((id) => known.has(id))
      const leading = new Set(wanted)
      const others = current.filter((id) => !leading.has(id))
      // Below the import's own root the imported pages lead; next to pages that were there before, they follow them.
      const order = parentId === null ? [...others, ...wanted] : [...wanted, ...others]
      if (order.every((id, i) => current[i] === id)) return
      await setPositions(tx.db, order, generateNKeysBetween(null, null, order.length))
      await tx.emitMany(
        'page.moved',
        wanted.map((pageId) => ({ pageId, spaceId, parentId: parent, oldSpaceId: spaceId, oldParentId: parent })),
      )
    })
  }

  async findUser(email: string): Promise<string | null> {
    const user = await this.#ctx.db
      .selectFrom('users')
      .select('id')
      .where(sql<string>`lower(email)`, '=', email.toLowerCase())
      .where('kind', '=', 'person')
      .where('disabled_at', 'is', null)
      .executeTakeFirst()
    return user?.id ?? null
  }

  async markImported(pageId: string, sourceEditedAt: string): Promise<void> {
    await this.#ctx.docs.flush(pageId)
    await this.#tx(async (tx) => {
      const item = await tx.db
        .selectFrom('import_items')
        .select(['source_updated_at', 'source_updated_by'])
        .where('page_id', '=', pageId)
        .where('kind', '=', 'page')
        .executeTakeFirst()
      // The times of the source replace those of the import's own writes.
      const page = await tx.db
        .updateTable('pages')
        .set({
          ...(item?.source_updated_at ? { updated_at: item.source_updated_at } : {}),
          updated_by: item?.source_updated_by ?? null,
          updated_by_agent: false,
        })
        .where('id', '=', pageId)
        .returning('updated_at')
        .executeTakeFirstOrThrow()
      const doc = await tx.db
        .selectFrom('page_docs')
        .select('revision')
        .where('page_id', '=', pageId)
        .executeTakeFirst()
      await tx.db
        .updateTable('import_items')
        .set({
          source_edited_at: sourceEditedAt,
          imported_updated_at: page.updated_at,
          imported_revision: doc?.revision ?? null,
        })
        .where('page_id', '=', pageId)
        .where('kind', '=', 'page')
        .execute()
    })
  }

  async report(problem: Problem): Promise<void> {
    // The run keeps the summary with the run; the log gets the single case for administrators.
    this.#ctx.log.debug({ kind: problem.kind, pageId: problem.pageId }, 'Import problem')
  }
}

/**
 * The database rules refuse some values that the source allows (a loop of sub-items, for example). Such a refusal
 * concerns one row: the importer reports it and goes on. Every other error stops the run.
 */
async function refusable(write: () => Promise<void>): Promise<void> {
  try {
    await write()
  } catch (error) {
    if (error instanceof AppError && (error.code === 'bad_request' || error.code === 'conflict'))
      throw new TargetRefusal(error.message)
    throw error
  }
}

const propertyKey = (databaseId: string, sourceId: string) => `${databaseId}:${sourceId}`

const toDate = (value: string | null): Date | null => (value ? new Date(value) : null)

/** JSON with sorted keys, so that a stored definition and a wanted one compare equal when only the order differs. */
function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, inner: unknown) =>
    inner && typeof inner === 'object' && !Array.isArray(inner)
      ? Object.fromEntries(Object.entries(inner).sort(([a], [b]) => a.localeCompare(b)))
      : inner,
  )
}

/**
 * A name that no other property of the database has. People may have added a property with the same name, and the
 * title column is called "Title" here; the import then adds a number instead of failing.
 */
async function freeName(tx: Tx, databaseId: string, wanted: string, except: string | null): Promise<string> {
  const rows = await tx.db
    .selectFrom('properties')
    .select(['id', 'name'])
    .where('database_id', '=', databaseId)
    .where('deleted_at', 'is', null)
    .execute()
  const taken = new Set(rows.filter((row) => row.id !== except).map((row) => row.name.toLowerCase()))
  taken.add('title')
  const base = wanted.trim().slice(0, 190) || 'Untitled property'
  if (!taken.has(base.toLowerCase())) return base
  for (let n = 2; ; n++) if (!taken.has(`${base} (${n})`.toLowerCase())) return `${base} (${n})`
}

/** Rows keep their number from the source, so that references like "#12" stay right. */
async function takeRowNumber(tx: Tx, databaseId: string, pageId: string, rowNumber: number): Promise<void> {
  const used = await tx.db
    .selectFrom('pages')
    .select('id')
    .where('database_id', '=', databaseId)
    .where('row_number', '=', rowNumber)
    .where('id', '<>', pageId)
    .executeTakeFirst()
  if (used) return
  await tx.db.updateTable('pages').set({ row_number: rowNumber }).where('id', '=', pageId).execute()
  await sql`update databases set next_row_number = greatest(next_row_number, ${rowNumber + 1})
    where page_id = ${databaseId}::uuid`.execute(tx.db)
}
