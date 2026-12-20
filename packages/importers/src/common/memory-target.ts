import { createHash, randomUUID } from 'node:crypto'
import { PropertyDefinition, type PropertyValue } from '@twigpage/schema/api'
import type { ImportBlock } from './blocks.ts'
import { type Problem, ProblemLog } from './problems.ts'
import type {
  Checkpoint,
  CheckpointStore,
  FileInput,
  ImportedItem,
  ImportTarget,
  NewNode,
  NewRow,
  PageMeta,
  PropertyInput,
  SavedProperty,
  VerificationInput,
} from './target.ts'
import { hasRefusedCharacters } from './text.ts'

export interface MemoryPage extends PageMeta {
  id: string
  kind: 'page' | 'database' | 'row'
  parentId: string | null
  databaseId: string | null
  sourceId: string
  sourceUrl: string
  template: boolean
  rowNumber: number | null
  values: Record<string, PropertyValue>
  content: ImportBlock[]
  verification: VerificationInput | null
  defaultTemplateId: string | null
  order: number
  /** Raised by every change; `importedVersion` is its value at the last `markImported`. */
  version: number
  importedVersion: number
  sourceEditedAt: string | null
  /** Put into the trash here, with everything below it. */
  deleted: boolean
}

export interface MemoryProperty extends PropertyInput {
  id: string
  databaseId: string
}

export interface MemoryFile extends FileInput {
  id: string
  pageId: string
  sha256: string
}

/** An import target in memory, for tests and dry runs. It checks inputs as strictly as the server. */
export class MemoryTarget implements ImportTarget, CheckpointStore {
  readonly pages = new Map<string, MemoryPage>()
  readonly properties = new Map<string, MemoryProperty>()
  readonly files = new Map<string, MemoryFile>()
  /** `pageId propertyId` → target page ids. */
  readonly relations = new Map<string, string[]>()
  readonly problems = new ProblemLog()
  readonly users = new Map<string, string>()
  checkpoint: Checkpoint | null = null
  /** Number of changing calls, to show that a repeated run changes nothing. */
  writes = 0
  /** Called before every changing call; a test can throw here to simulate a crash. */
  beforeWrite: ((operation: string) => void) | null = null
  #order = 0
  #report: ((problem: Problem) => void) | null = null

  constructor(users: Record<string, string> = {}) {
    for (const [email, id] of Object.entries(users)) this.users.set(email.toLowerCase(), id)
  }

  #write(operation: string, ...args: unknown[]): void {
    this.beforeWrite?.(operation)
    // The server's database refuses these characters; importers must clean them before.
    if (hasRefusedCharacters(args)) throw new Error(`${operation}: text with characters PostgreSQL refuses`)
    this.writes++
  }

  setReporter(report: (problem: Problem) => void): void {
    this.#report = report
  }

  /** Puts a page into the trash, as a person here would, with everything below it. */
  trash(pageId: string): void {
    const page = this.#page(pageId)
    page.deleted = true
    for (const child of this.children(pageId)) this.trash(child.id)
  }

  #page(id: string): MemoryPage {
    const page = this.pages.get(id)
    if (!page) throw new Error(`No page ${id}`)
    return page
  }

  #touch(page: MemoryPage): void {
    page.version++
  }

  /** A change by a person here, as tests need it for "changed on both sides". */
  localEdit(pageId: string, change: (page: MemoryPage) => void = () => {}): void {
    const page = this.#page(pageId)
    change(page)
    this.#touch(page)
  }

  bySource(sourceId: string): MemoryPage | undefined {
    for (const page of this.pages.values()) if (page.sourceId === sourceId) return page
    return undefined
  }

  children(parentId: string | null): MemoryPage[] {
    return [...this.pages.values()].filter((p) => p.parentId === parentId).sort((a, b) => a.order - b.order)
  }

  propertiesOf(databaseId: string): MemoryProperty[] {
    return [...this.properties.values()].filter((p) => p.databaseId === databaseId)
  }

  async find(sourceId: string): Promise<ImportedItem | null> {
    const page = this.bySource(sourceId)
    if (!page) return null
    return {
      id: page.id,
      kind: page.kind,
      sourceEditedAt: page.sourceEditedAt,
      changedLocally: page.deleted || (page.sourceEditedAt !== null && page.version !== page.importedVersion),
      inTrash: page.deleted,
    }
  }

  async importedPages(): Promise<string[]> {
    return [...this.pages.values()].filter((p) => p.kind === 'page').map((p) => p.sourceId)
  }

  #create(kind: MemoryPage['kind'], input: NewNode, extra: Partial<MemoryPage> = {}): string {
    if (this.bySource(input.sourceId)) throw new Error(`Source id ${input.sourceId} exists already`)
    if (input.parentId !== null && this.#page(input.parentId).deleted) {
      if (kind === 'row') throw new Error('The database is in the trash')
      // Like the server: the nearest ancestor that is not in the trash, or the top of the import.
      let parent: MemoryPage | null = this.#page(input.parentId)
      while (parent && (parent.deleted || parent.kind === 'database'))
        parent = parent.parentId ? this.#page(parent.parentId) : null
      input = { ...input, parentId: parent?.id ?? null }
      this.#report?.({
        kind: 'placed_elsewhere',
        pageId: null,
        sourceUrl: input.sourceUrl,
        text: `"${input.title}" was placed elsewhere: its parent is in the trash here.`,
      })
    }
    if (input.title.length > 2000) throw new Error('Title too long')
    checkIcon(input.icon)
    const id = randomUUID()
    this.pages.set(id, {
      ...input,
      id,
      kind,
      databaseId: null,
      template: false,
      rowNumber: null,
      values: {},
      content: [],
      verification: null,
      defaultTemplateId: null,
      order: this.#order++,
      version: 1,
      importedVersion: 0,
      sourceEditedAt: null,
      deleted: false,
      ...extra,
    })
    return id
  }

  async createPage(input: NewNode): Promise<string> {
    this.#write('createPage', input)
    return this.#create('page', input)
  }

  async createDatabase(input: NewNode): Promise<string> {
    this.#write('createDatabase', input)
    return this.#create('database', input)
  }

  async createRow(databaseId: string, input: NewRow): Promise<string> {
    this.#write('createRow', input)
    if (this.#page(databaseId).kind !== 'database') throw new Error('Rows belong to databases')
    if (input.parentId !== databaseId) throw new Error('The parent of a row is its database')
    return this.#create('row', input, { databaseId, template: input.template, rowNumber: input.rowNumber })
  }

  async updatePage(pageId: string, meta: Partial<PageMeta>): Promise<void> {
    this.#write('updatePage', meta)
    const page = this.#page(pageId)
    if (meta.icon !== undefined) checkIcon(meta.icon)
    Object.assign(page, meta)
    this.#touch(page)
  }

  async saveProperty(databaseId: string, input: PropertyInput): Promise<SavedProperty> {
    if (this.#page(databaseId).kind !== 'database') throw new Error('Properties belong to databases')
    PropertyDefinition.parse(input.definition)
    const name = input.name.trim()
    if (name.length < 1 || name.length > 200) throw new Error(`Bad property name "${input.name}"`)
    const existing = this.propertiesOf(databaseId).find((p) => p.sourceId === input.sourceId)
    const id = existing?.id ?? shortHash(`${databaseId}:${input.sourceId}`)
    const definition = (p: PropertyInput) =>
      JSON.stringify([
        p.name,
        p.description,
        p.definition.type === 'relation' ? { ...p.definition.config, inverseId: null } : p.definition,
      ])
    if (existing && definition(existing) === definition(input)) {
      const inverse =
        input.inverse &&
        this.propertiesOf(input.definition.type === 'relation' ? input.definition.config.databaseId : '').find(
          (p) => p.sourceId === input.inverse?.sourceId,
        )
      return { id, inverseId: inverse?.id ?? null }
    }
    this.#write('saveProperty', input)
    // Like a conversion on the server: values of another type do not stay behind.
    if (existing && existing.definition.type !== input.definition.type)
      for (const page of this.children(databaseId)) delete page.values[id]
    this.properties.set(`${databaseId}:${id}`, { ...input, id, databaseId })
    let inverseId: string | null = null
    if (input.definition.type === 'relation' && input.inverse) {
      const other = input.definition.config.databaseId
      if (this.#page(other).kind !== 'database') throw new Error('Relations point to databases')
      const before = this.propertiesOf(other).find((p) => p.sourceId === input.inverse?.sourceId)
      inverseId = before?.id ?? shortHash(`${other}:${input.inverse.sourceId}`)
      // The other side may have been a snapshot while this database was missing; its values go with the type.
      if (before && before.definition.type !== 'relation')
        for (const page of this.children(other)) delete page.values[inverseId]
      this.properties.set(`${other}:${inverseId}`, {
        sourceId: input.inverse.sourceId,
        name: input.inverse.name,
        description: null,
        definition: { type: 'relation', config: { ...input.definition.config, databaseId, inverseId: id } },
        id: inverseId,
        databaseId: other,
      })
      const own = this.properties.get(`${databaseId}:${id}`)!
      own.definition = { type: 'relation', config: { ...input.definition.config, inverseId } }
    }
    return { id, inverseId }
  }

  async setValues(pageId: string, values: Record<string, PropertyValue>): Promise<void> {
    this.#write('setValues', values)
    const page = this.#page(pageId)
    if (page.kind !== 'row' || !page.databaseId) throw new Error('Only rows have values')
    for (const [propertyId, value] of Object.entries(values)) {
      const property = this.properties.get(`${page.databaseId}:${propertyId}`)
      if (!property) throw new Error(`No property ${propertyId}`)
      checkValue(property, value, this)
      page.values[propertyId] = value
    }
    this.#touch(page)
  }

  async setRelations(pageId: string, propertyId: string, targetPageIds: readonly string[]): Promise<void> {
    this.#write('setRelations')
    const page = this.#page(pageId)
    const property = this.properties.get(`${page.databaseId}:${propertyId}`)
    if (property?.definition.type !== 'relation') throw new Error(`No relation ${propertyId}`)
    if (property.definition.config.single && targetPageIds.length > 1)
      throw new Error('A single relation holds one row')
    for (const target of targetPageIds)
      if (this.#page(target).databaseId !== property.definition.config.databaseId)
        throw new Error('Relation target is not a row of the related database')
    // No links is the same as no relation value, as on the server.
    if (targetPageIds.length) this.relations.set(`${pageId} ${propertyId}`, [...targetPageIds])
    else this.relations.delete(`${pageId} ${propertyId}`)
    this.#touch(page)
  }

  async setVerification(pageId: string, verification: VerificationInput | null): Promise<void> {
    const page = this.#page(pageId)
    if (JSON.stringify(page.verification) === JSON.stringify(verification)) return
    this.#write('setVerification')
    page.verification = verification
  }

  async setDefaultTemplate(databaseId: string, templatePageId: string | null): Promise<void> {
    const page = this.#page(databaseId)
    if (page.defaultTemplateId === templatePageId) return
    this.#write('setDefaultTemplate')
    page.defaultTemplateId = templatePageId
  }

  async storeFile(pageId: string, input: FileInput): Promise<string> {
    this.#page(pageId)
    const sha256 = createHash('sha256').update(input.body).digest('hex')
    for (const file of this.files.values())
      if (file.pageId === pageId && file.sourceId === input.sourceId && file.sha256 === sha256) return file.id
    this.#write('storeFile')
    const id = randomUUID()
    this.files.set(id, { ...input, id, pageId, sha256 })
    return id
  }

  async readContent(pageId: string): Promise<ImportBlock[]> {
    return structuredClone(this.#page(pageId).content)
  }

  async writeContent(pageId: string, blocks: readonly ImportBlock[]): Promise<void> {
    this.#write('writeContent', blocks)
    const page = this.#page(pageId)
    checkBlocks(blocks)
    page.content = structuredClone([...blocks])
    this.#touch(page)
  }

  async arrangeChildren(parentId: string | null, childIds: readonly string[]): Promise<void> {
    const current = this.children(parentId).map((p) => p.id)
    const wanted = [...childIds, ...current.filter((id) => !childIds.includes(id))]
    if (wanted.every((id, i) => current[i] === id)) return
    this.#write('arrangeChildren')
    const base = this.#order
    wanted.forEach((id, i) => {
      const page = this.#page(id)
      if (page.parentId !== parentId) throw new Error(`${id} is not a child of ${parentId}`)
      page.order = base + i
    })
    this.#order += wanted.length
  }

  async findUser(email: string): Promise<string | null> {
    return this.users.get(email.toLowerCase()) ?? null
  }

  async markImported(pageId: string, sourceEditedAt: string): Promise<void> {
    const page = this.#page(pageId)
    page.importedVersion = page.version
    page.sourceEditedAt = sourceEditedAt
  }

  async report(problem: Problem): Promise<void> {
    this.problems.add(problem)
  }

  async load(): Promise<Checkpoint | null> {
    return this.checkpoint ? structuredClone(this.checkpoint) : null
  }

  async save(checkpoint: Checkpoint): Promise<void> {
    this.checkpoint = structuredClone(checkpoint)
  }
}

const shortHash = (value: string): string =>
  BigInt(`0x${createHash('sha256').update(value).digest('hex').slice(0, 15)}`)
    .toString(36)
    .padStart(8, '0')
    .slice(0, 8)

function checkIcon(icon: string | null): void {
  if (icon !== null && (icon.length > 200 || /^https?:/.test(icon))) throw new Error(`Bad icon ${icon}`)
}

const ID_PATTERN = /^[0-9a-f-]{36}$/

function checkValue(property: MemoryProperty, value: PropertyValue, target: MemoryTarget): void {
  if (value === null) return
  const { definition } = property
  const fail = () => {
    throw new Error(`Bad value for ${property.name} (${definition.type}): ${JSON.stringify(value)}`)
  }
  switch (definition.type) {
    case 'text':
    case 'url':
    case 'email':
    case 'phone':
      if (typeof value !== 'string') fail()
      break
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) fail()
      break
    case 'checkbox':
      if (typeof value !== 'boolean') fail()
      break
    case 'select':
    case 'status':
      if (typeof value !== 'string' || !definition.config.options.some((o) => o.id === value)) fail()
      break
    case 'multi_select':
      if (!Array.isArray(value) || !value.every((v) => definition.config.options.some((o) => o.id === v))) fail()
      break
    case 'date':
      if (typeof value !== 'object' || Array.isArray(value) || typeof value.start !== 'string') fail()
      break
    case 'person':
      if (!Array.isArray(value) || !value.every((v) => ID_PATTERN.test(v))) fail()
      break
    case 'files':
      if (!Array.isArray(value) || !value.every((v) => target.files.has(v))) fail()
      break
    default:
      throw new Error(`Values of type ${definition.type} are not written by imports`)
  }
}

const KNOWN_BLOCKS = new Set([
  'paragraph',
  'heading',
  'quote',
  'bulletListItem',
  'numberedListItem',
  'checkListItem',
  'toggleListItem',
  'codeBlock',
  'table',
  'file',
  'image',
  'video',
  'audio',
  'divider',
  'callout',
  'mermaid',
  'math',
  'columnList',
  'column',
  'databaseView',
  'bookmark',
  'tableOfContents',
  'childPages',
  'unknown',
])

/** The checks of the document schema that matter for imports: known types, unique ids, column rules. */
function checkBlocks(blocks: readonly ImportBlock[]): void {
  const ids = new Set<string>()
  const visit = (list: readonly ImportBlock[], parent: string | null) => {
    for (const block of list) {
      if (!KNOWN_BLOCKS.has(block.type)) throw new Error(`Unknown block type ${block.type}`)
      if (block.id !== undefined) {
        if (ids.has(block.id)) throw new Error(`Block id ${block.id} used twice`)
        if (block.id.length < 1 || block.id.length > 100) throw new Error('Bad block id')
        ids.add(block.id)
      }
      if ((block.type === 'column') !== (parent === 'columnList')) throw new Error('Columns only in column lists')
      if (block.type === 'columnList' && (block.children?.length ?? 0) < 2) throw new Error('Column list needs two')
      if (block.type === 'columnList' && parent === 'column') throw new Error('No column lists in columns')
      visit(block.children ?? [], block.type)
    }
  }
  visit(blocks, null)
}
