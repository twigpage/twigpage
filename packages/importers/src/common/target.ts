import type { PropertyDefinition, PropertyValue } from '@twigpage/schema/api'
import type { ImportBlock } from './blocks.ts'
import type { Problem, ProblemLogState, ProblemSummary } from './problems.ts'

/**
 * Where an import writes to. The server implements it on its services; tests use `MemoryTarget`. Importers find
 * earlier imported objects again by their source id, so that a repeated run updates instead of duplicating.
 * Ids in and out are local ids, except where a name says `source`.
 */
export interface ImportTarget {
  /** An object imported earlier, by its source id. */
  find(sourceId: string): Promise<ImportedItem | null>
  /** Source ids of all pages (not rows or databases) imported earlier from this source, to find them again. */
  importedPages(): Promise<string[]>
  createPage(input: NewNode): Promise<string>
  /** A database page with only the title column. Properties follow with `saveProperty`. */
  createDatabase(input: NewNode): Promise<string>
  createRow(databaseId: string, input: NewRow): Promise<string>
  updatePage(pageId: string, meta: Partial<PageMeta>): Promise<void>
  /** Creates the property, or updates the one imported earlier with the same source id. */
  saveProperty(databaseId: string, input: PropertyInput): Promise<SavedProperty>
  /** Values by local property id. Relations are set with `setRelations`. */
  setValues(pageId: string, values: Record<string, PropertyValue>): Promise<void>
  /** Replaces the links of one relation property of a row. */
  setRelations(pageId: string, propertyId: string, targetPageIds: readonly string[]): Promise<void>
  setVerification(pageId: string, verification: VerificationInput | null): Promise<void>
  setDefaultTemplate(databaseId: string, templatePageId: string | null): Promise<void>
  /** Stores a file of a page and returns its id. The same source id with the same content may return the earlier id. */
  storeFile(pageId: string, input: FileInput): Promise<string>
  readContent(pageId: string): Promise<ImportBlock[]>
  /** Replaces the whole content of the page. */
  writeContent(pageId: string, blocks: readonly ImportBlock[]): Promise<void>
  /** Puts the given children of a parent (null: the import root) in this order, before any others. */
  arrangeChildren(parentId: string | null, childIds: readonly string[]): Promise<void>
  /** A local person with exactly this email address, if there is one. */
  findUser(email: string): Promise<string | null>
  /** Remembers the state of the source that the page now reflects, and that nobody here has changed it since. */
  markImported(pageId: string, sourceEditedAt: string): Promise<void>
  report(problem: Problem): Promise<void>
  /**
   * Gives the target a way to report what it decided on its own, such as placing a page elsewhere because its parent is
   * in the trash. The importer adds such problems to the run's report.
   */
  setReporter?(report: (problem: Problem) => void): void
}

export interface ImportedItem {
  id: string
  kind: 'page' | 'database' | 'row'
  /** `sourceEditedAt` of the last completed import of this object, null if the last run stopped before. */
  sourceEditedAt: string | null
  /** Somebody here changed the page after its last import. */
  changedLocally: boolean
  /** The page is in the trash here (then `changedLocally` is true as well). */
  inTrash?: boolean
}

export interface PageMeta {
  title: string
  /** Emoji or `tp-file:<id>`. */
  icon: string | null
  /** `tp-file:<id>` or an address. */
  cover: string | null
  /** Taken over as far as the target allows. User ids are local ids. */
  createdAt: string | null
  createdBy: string | null
  updatedAt: string | null
  updatedBy: string | null
}

export interface NewNode extends PageMeta {
  sourceId: string
  /** Other ids under which links in the source lead to this object. */
  aliases?: readonly string[]
  sourceUrl: string
  /** Local parent page; null for the root of the import. */
  parentId: string | null
}

export interface NewRow extends NewNode {
  template: boolean
  /** Number of the unique id property in the source, if there is one. */
  rowNumber: number | null
}

export interface PropertyInput {
  sourceId: string
  name: string
  description: string | null
  definition: PropertyDefinition
  /** For a two-way relation: the property on the other side. */
  inverse?: { sourceId: string; name: string }
}

export interface SavedProperty {
  id: string
  inverseId: string | null
}

export interface VerificationInput {
  state: 'verified' | 'expired' | 'unverified'
  verifiedBy: string | null
  verifiedAt: string | null
  expiresAt: string | null
}

export interface FileInput {
  sourceId: string
  name: string
  mime: string
  body: Uint8Array
}

/** Where a run keeps its progress, so that it can continue after a stop. */
export interface CheckpointStore {
  load(): Promise<Checkpoint | null>
  save(checkpoint: Checkpoint): Promise<void>
}

export interface ImportCounts {
  pages: number
  databases: number
  rows: number
  blocks: number
  files: number
  relations: number
}

export interface Checkpoint {
  version: 1
  /** Importer-specific progress, plain JSON. */
  progress: Record<string, unknown>
  counts: ImportCounts
  problems: ProblemLogState
}

export interface ProgressUpdate {
  step: string
  counts: ImportCounts
  problems: ProblemSummary[]
}

/**
 * Thrown by a target that refuses one write for a rule of its own (a loop of sub-items, a value it does not accept).
 * The importer reports it and goes on; any other error stops the run.
 */
export class TargetRefusal extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TargetRefusal'
  }
}

export const emptyCounts = (): ImportCounts => ({ pages: 0, databases: 0, rows: 0, blocks: 0, files: 0, relations: 0 })
