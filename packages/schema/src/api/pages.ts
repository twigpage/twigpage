import { z } from 'zod'
import { Grant } from './admin.ts'
import { Author, Icon, Id, Role, Timestamp, Title, UserRef } from './common.ts'
import { MAX_MARKDOWN_CHARS } from './content.ts'
import { ChangeProperties, PropertyValues, RelatedPage } from './properties.ts'

export const PageKind = z.enum(['page', 'database'])
export type PageKind = z.infer<typeof PageKind>

export const Space = z.object({
  id: Id,
  name: z.string(),
  icon: Icon,
  description: z.string().nullable(),
  /** PostgreSQL text search configuration, for example `english`, `german` or `simple`. */
  language: z.string(),
  /** Null when the reader may only see single pages of the space. */
  role: Role.nullable(),
})
export type Space = z.infer<typeof Space>
export const SaveSpace = z.object({
  name: z.string().trim().min(1).max(200),
  icon: Icon.optional(),
  description: z.string().max(2000).nullable().optional(),
  language: z
    .string()
    .regex(/^[a-z]+$/)
    .optional(),
})

/** The creator always gets full access; `grants` adds further people and groups. */
export const CreateSpace = SaveSpace.extend({ grants: z.array(Grant).max(500).optional() })
export const UpdateSpace = SaveSpace.partial()
/** Deleting a space must repeat its name, also when it is deleted for good. */
export const DeleteSpaceQuery = z.object({ confirm: z.string() })
/** For administrators: a space that can be restored, or deleted for good. */
export const DeletedSpace = z.object({
  id: Id,
  name: z.string(),
  icon: Icon,
  deletedAt: Timestamp,
  deletedBy: UserRef.nullable(),
  /** Pages and rows that come back with the space, without those in its trash. */
  pageCount: z.number().int(),
  /** It is being deleted for good: it cannot be restored any more, and is gone from the list when that is done. */
  purging: z.boolean(),
})
export type DeletedSpace = z.infer<typeof DeletedSpace>
export const TreeQuery = z.object({ parentId: Id.optional() })
/** Comma-separated ids. The sidebar loads the top level of every space with one request instead of one for each. */
export const TopLevelsQuery = z.object({
  spaceIds: z
    .string()
    .transform((value) => value.split(',').filter(Boolean))
    .pipe(z.array(Id).min(1).max(100)),
})

export const TreeNode = z.object({
  id: Id,
  spaceId: Id,
  parentId: Id.nullable(),
  kind: PageKind,
  title: Title,
  icon: Icon,
  hasChildren: z.boolean(),
  role: Role,
  /** The page has its own permissions instead of inheriting them. */
  restricted: z.boolean(),
})
export type TreeNode = z.infer<typeof TreeNode>
/** Top level of one space. Spaces the reader may not see are left out of the list. */
export const TopLevel = z.object({ spaceId: Id, pages: z.array(TreeNode) })
export type TopLevel = z.infer<typeof TopLevel>

export const Verification = z.object({
  owner: UserRef.nullable(),
  verifiedAt: Timestamp.nullable(),
  verifiedBy: UserRef.nullable(),
  expiresAt: Timestamp.nullable(),
  state: z.enum(['verified', 'expired', 'unverified']),
})
export type Verification = z.infer<typeof Verification>
/** `expiresInDays` null: stays verified until somebody removes it. */
export const SetVerification = z.object({
  ownerId: Id,
  verified: z.boolean(),
  expiresInDays: z.number().int().min(1).max(3650).nullable(),
})

export const Page = z.object({
  id: Id,
  spaceId: Id,
  parentId: Id.nullable(),
  /** Set when the page is a row of a database. */
  databaseId: Id.nullable(),
  kind: PageKind,
  title: Title,
  icon: Icon,
  cover: z.string().nullable(),
  fullWidth: z.boolean(),
  /** Published, but in no navigation or search of a published site. */
  linkOnly: z.boolean(),
  restricted: z.boolean(),
  role: Role,
  /** Visible ancestors, outermost first. */
  breadcrumbs: z.array(RelatedPage),
  /** Property values if the page is a row. */
  properties: PropertyValues,
  createdAt: Timestamp,
  createdBy: Author,
  updatedAt: Timestamp,
  updatedBy: Author,
  deletedAt: Timestamp.nullable(),
  verification: Verification.nullable(),
  favorite: z.boolean(),
  watching: z.boolean(),
  openThreads: z.number().int(),
})
export type Page = z.infer<typeof Page>

/** Position among the siblings: directly after or before a sibling, otherwise at the end. `after: null` = first. */
export const Placement = z.object({ after: Id.nullable().optional(), before: Id.nullable().optional() })
export const CreatePage = Placement.extend({
  /** May be given by the client, so that it can open the page without waiting. */
  id: Id.optional(),
  spaceId: Id,
  parentId: Id.nullable().default(null),
  title: Title.default(''),
  icon: Icon.default(null),
  markdown: z.string().max(MAX_MARKDOWN_CHARS).optional(),
  blocks: z.array(z.unknown()).max(20_000).optional(),
  /** Only for rows, where `parentId` is a database. */
  properties: ChangeProperties.optional(),
  templateId: Id.optional(),
})
export type CreatePage = z.input<typeof CreatePage>
/**
 * Page cover: a built-in gradient (`gradient:<n>`), an uploaded file (`tp-file:<id>`) or an `https://` address. Other
 * schemes would let a page load from anywhere the browser reaches, and the value ends up in CSS.
 */
export const PageCover = z
  .string()
  .max(500)
  .refine(
    (value) =>
      /^gradient:\d{1,4}$/.test(value) ||
      /^tp-file:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value) ||
      /^https:\/\/[^\s"'\\()<>]+$/i.test(value),
    'A cover is gradient:<n>, tp-file:<id> or an https:// address.',
  )
export const UpdatePage = z.object({
  title: Title.optional(),
  icon: Icon.optional(),
  cover: PageCover.nullable().optional(),
  fullWidth: z.boolean().optional(),
  linkOnly: z.boolean().optional(),
})
export type UpdatePage = z.infer<typeof UpdatePage>
export const MovePage = Placement.extend({ spaceId: Id, parentId: Id.nullable() })
export type MovePage = z.infer<typeof MovePage>
export const DuplicatePage = z.object({ withChildren: z.boolean().default(false) })

export const TrashItem = z.object({
  id: Id,
  title: Title,
  icon: Icon,
  kind: PageKind,
  spaceId: Id,
  deletedAt: Timestamp,
  deletedBy: UserRef.nullable(),
  pageCount: z.number().int(),
  /** Give it as `cursor` to get the items after this one. */
  cursor: z.string(),
})
export type TrashItem = z.infer<typeof TrashItem>
export const Backlink = z.object({
  page: RelatedPage,
  blockId: z.string().nullable(),
  kind: z.enum(['link', 'mention', 'embed']),
})
export type Backlink = z.infer<typeof Backlink>

/**
 * `complete`: the page has all words of the search. `similar`: all of them, some only with a typing error. `partial`:
 * not all of them: most of them if few pages have all words, or, if no page has all or most of them, the words that say
 * most (a word few pages have counts more than a common one). The last two only come if few pages have all words.
 */
export const SearchMatch = z.enum(['complete', 'similar', 'partial'])
export type SearchMatch = z.infer<typeof SearchMatch>
export const SearchHit = z.object({
  page: RelatedPage.extend({ spaceId: Id, kind: PageKind, databaseId: Id.nullable() }),
  breadcrumbs: z.array(RelatedPage),
  /** Plain text with `<<` and `>>` around the matches. */
  snippet: z.string(),
  match: SearchMatch,
  /** With `partial`: the words of the search that the page does not have, as they were typed. */
  missing: z.array(z.string()).optional(),
  updatedAt: Timestamp,
})
export type SearchHit = z.infer<typeof SearchHit>
export const SearchQuery = z.object({
  q: z.string().trim().min(1).max(500),
  spaceId: Id.optional(),
  /** Only this page and everything below it. */
  under: Id.optional(),
  titlesOnly: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  editedAfter: z.iso.date().optional(),
  editedBy: Id.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  offset: z.coerce.number().int().min(0).max(1000).default(0),
})
export const SearchResult = z.object({ hits: z.array(SearchHit), total: z.number().int() })
export type SearchResult = z.infer<typeof SearchResult>

/** The pages deleted last come first. Fewer items than `limit` mean that the list ends there. */
export const TrashQuery = z.object({
  spaceId: Id.optional(),
  /** Part of the title. */
  q: z.string().trim().max(200).default(''),
  /** `cursor` of the last item received. */
  cursor: z.string().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(500),
})
export const RecentPage = RelatedPage.extend({
  spaceId: Id,
  kind: PageKind,
  databaseId: Id.nullable(),
  visitedAt: Timestamp,
})
export type RecentPage = z.infer<typeof RecentPage>
/** Quick switcher and mentions. Without `q`: the pages visited last. */
export const TitleSearchQuery = z.object({
  q: z.string().trim().max(200).default(''),
  limit: z.coerce.number().int().min(1).max(50).default(10),
})
export const TitleHit = RelatedPage.extend({
  spaceId: Id,
  kind: PageKind,
  databaseId: Id.nullable(),
  breadcrumbs: z.array(RelatedPage),
})
export type TitleHit = z.infer<typeof TitleHit>
