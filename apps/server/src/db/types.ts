import type {
  GrantSubject,
  NotificationKind,
  PropertyDefinition,
  Role,
  UserSettings,
  VersionKind,
} from '@twigpage/schema/api'
import type { ColumnType, Generated, JSONColumnType, Selectable } from 'kysely'

/** Hand-written table types. Keep them in step with `migrations/`. */

type Time = ColumnType<Date, Date | string, Date | string>
type TimeDefault = ColumnType<Date, Date | string | undefined, Date | string>
type TimeNull = ColumnType<Date | null, Date | string | null | undefined, Date | string | null>
/** bigint arrives as string from the driver; the values here stay far below 2^53 and are parsed, see `db/index.ts`. */
type BigInteger = ColumnType<number, number | bigint, number | bigint>
type BigIntegerDefault = ColumnType<number, number | bigint | undefined, number | bigint>
type Json<T extends object | null> = JSONColumnType<T, string, string>
type JsonDefault<T extends object | null> = JSONColumnType<T, string | undefined, string>
type Null<T> = ColumnType<T | null, T | null | undefined, T | null>

export interface UsersTable {
  id: string
  kind: ColumnType<'person' | 'service', 'person' | 'service' | undefined, never>
  issuer: Null<string>
  subject: Null<string>
  email: Null<string>
  name: string
  avatar_url: Null<string>
  is_admin: Generated<boolean>
  disabled_at: TimeNull
  owner_id: Null<string>
  settings: JsonDefault<Partial<UserSettings>>
  created_at: TimeDefault
  last_seen_at: TimeNull
}
export interface GroupsTable {
  id: string
  name: string
  external_id: Null<string>
  created_at: TimeDefault
}
export interface GroupMembersTable {
  group_id: string
  user_id: string
  source: 'manual' | 'provider'
}
export interface SessionsTable {
  id: string
  token_hash: string
  user_id: string
  csrf_token: string
  user_agent: Null<string>
  created_at: TimeDefault
  last_seen_at: TimeDefault
  expires_at: Time
}
export interface SavedChangesTable {
  user_id: string
  key: string
  saved_at: TimeDefault
}
export interface LoginAttemptsTable {
  state_hash: string
  data: Json<Record<string, unknown>>
  expires_at: Time
}
export interface ApiTokensTable {
  id: string
  user_id: string
  name: string
  token_hash: string
  prefix: string
  scope: 'read' | 'write'
  created_by: string
  created_at: TimeDefault
  expires_at: Time
  last_used_at: TimeNull
  revoked_at: TimeNull
}
export interface AuditLogTable {
  id: string
  at: TimeDefault
  actor_id: Null<string>
  agent: Generated<boolean>
  action: string
  target_kind: Null<string>
  target_id: Null<string>
  data: JsonDefault<Record<string, unknown>>
  /** The address the request came from. Null for the server's own work and for entries older than the column. */
  ip: Null<string>
}
export interface SpacesTable {
  id: string
  name: string
  icon: Null<string>
  description: Null<string>
  language: Generated<string>
  position: string
  created_by: Null<string>
  created_at: TimeDefault
  deleted_at: TimeNull
  deleted_by: Null<string>
  purging_since: TimeNull
}
export interface PagesTable {
  id: string
  space_id: string
  parent_id: Null<string>
  position: string
  kind: ColumnType<'page' | 'database', 'page' | 'database' | undefined, 'page' | 'database'>
  database_id: Null<string>
  is_template: Generated<boolean>
  title: Generated<string>
  icon: Null<string>
  cover: Null<string>
  full_width: Generated<boolean>
  link_only: Generated<boolean>
  properties: JsonDefault<Record<string, unknown>>
  row_number: ColumnType<number | null, number | null | undefined, number | null>
  restricted: Generated<boolean>
  access_root: string
  source_system: Null<string>
  source_id: Null<string>
  created_by: Null<string>
  created_by_agent: Generated<boolean>
  created_at: TimeDefault
  updated_by: Null<string>
  updated_by_agent: Generated<boolean>
  updated_at: TimeDefault
  deleted_at: TimeNull
  deleted_by: Null<string>
  deleted_root: Null<string>
}
export interface GrantsTable {
  target_id: string
  subject_kind: GrantSubject['kind']
  subject_id: Null<string>
  role: Role
  created_by: Null<string>
  created_at: TimeDefault
}
export interface PageDocsTable {
  page_id: string
  ydoc: Buffer
  revision: BigIntegerDefault
  schema_version: number
  search_text: Generated<string>
  search_vector: ColumnType<string, string | undefined, string>
  derive_version: Generated<number>
  updated_at: TimeDefault
}
export interface PageLinksTable {
  from_page: string
  to_page: string
  from_block: string
  to_block: Null<string>
  kind: 'link' | 'mention' | 'embed'
}
export interface VersionAuthor {
  userId: string
  agent: boolean
}
export interface PageVersionsTable {
  id: string
  page_id: string
  created_at: TimeDefault
  kind: VersionKind
  name: Null<string>
  title: string
  icon: Null<string>
  properties: JsonDefault<Record<string, unknown>>
  ydoc: Buffer
  schema_version: number
  revision: BigInteger
  authors: JsonDefault<VersionAuthor[]>
  created_by: Null<string>
}
export interface PagePendingAuthorsTable {
  page_id: string
  user_id: string
  agent: boolean
  first_at: TimeDefault
  last_at: TimeDefault
}
export interface CommentThreadsTable {
  id: string
  page_id: string
  block_id: Null<string>
  quote: Null<string>
  created_by: Null<string>
  created_at: TimeDefault
  resolved_at: TimeNull
  resolved_by: Null<string>
}
export interface CommentsTable {
  id: string
  thread_id: string
  author_id: Null<string>
  agent: Generated<boolean>
  body: Null<string>
  created_at: TimeDefault
  edited_at: TimeNull
  deleted_at: TimeNull
}
export interface CommentReactionsTable {
  comment_id: string
  user_id: string
  emoji: string
  created_at: TimeDefault
}
export interface VerificationsTable {
  page_id: string
  owner_id: Null<string>
  verified_at: TimeNull
  verified_by: Null<string>
  expires_at: TimeNull
  reminded_at: TimeNull
}
export interface FilesTable {
  id: string
  /** Null after the page was deleted for good. */
  page_id: Null<string>
  storage_key: string
  name: string
  mime: string
  size_bytes: BigInteger
  sha256: string
  width: Null<number>
  height: Null<number>
  source_id: Null<string>
  created_by: Null<string>
  created_at: TimeDefault
  unused_since: TimeNull
}
export interface KnownMentionsTable {
  page_id: string
  block_id: string
  user_id: string
  created_at: TimeDefault
}
export interface FavoritesTable {
  user_id: string
  page_id: string
  position: string
}
export interface WatchesTable {
  user_id: string
  page_id: string
}
export interface PageVisitsTable {
  user_id: string
  page_id: string
  visited_at: TimeDefault
}
export interface NotificationsTable {
  id: string
  user_id: string
  kind: NotificationKind
  page_id: Null<string>
  thread_id: Null<string>
  block_id: Null<string>
  actor_id: Null<string>
  agent: Generated<boolean>
  excerpt: Generated<string>
  dedupe_key: Null<string>
  created_at: TimeDefault
  read_at: TimeNull
  emailed_at: TimeNull
}
export interface DatabasesTable {
  page_id: string
  default_template_id: Null<string>
  next_row_number: BigIntegerDefault
}
export interface PropertiesTable {
  database_id: string
  id: string
  name: string
  description: Null<string>
  type: PropertyDefinition['type']
  config: JsonDefault<Record<string, unknown>>
  internal: Generated<boolean>
  position: string
  created_at: TimeDefault
  deleted_at: TimeNull
}
export interface ViewsTable {
  id: string
  database_id: string
  name: string
  type: string
  config: JsonDefault<Record<string, unknown>>
  position: string
  created_by: Null<string>
  created_at: TimeDefault
}
export interface RelationsTable {
  database_id: string
  property_id: string
  from_page: string
  to_page: string
  created_at: TimeDefault
}
export interface PropertyLogTable {
  id: string
  page_id: string
  /** Null for titles. */
  database_id: Null<string>
  field: string
  field_name: string
  actor_id: Null<string>
  agent: Generated<boolean>
  at: TimeDefault
  old_value: ColumnType<unknown, string | null | undefined, string | null>
  new_value: ColumnType<unknown, string | null | undefined, string | null>
}
export interface EventsTable {
  seq: ColumnType<number, never, never>
  /** The transaction that wrote the event. Consumers read it with plain SQL, see `core/outbox.ts`. */
  xid: Generated<string>
  type: string
  page_id: Null<string>
  space_id: Null<string>
  data: Json<Record<string, unknown>>
  actor_id: Null<string>
  agent: Generated<boolean>
  created_at: TimeDefault
}
export interface EventCursorsTable {
  consumer: string
  xid: Generated<string>
  seq: BigInteger
}
export interface WebhooksTable {
  id: string
  owner_id: string
  name: string
  url: string
  secret: Buffer
  events: string[]
  scope_id: Null<string>
  enabled: Generated<boolean>
  created_at: TimeDefault
  last_success_at: TimeNull
  last_error_at: TimeNull
  last_error: Null<string>
}
export interface WebhookDeliveriesTable {
  id: string
  webhook_id: string
  event_seq: BigInteger
  event: string
  body: Json<Record<string, unknown>>
  status: ColumnType<
    'pending' | 'delivered' | 'failed',
    'pending' | 'delivered' | 'failed' | undefined,
    'pending' | 'delivered' | 'failed'
  >
  attempts: Generated<number>
  response_status: Null<number>
  error: Null<string>
  created_at: TimeDefault
  finished_at: TimeNull
}
export interface PublishSitesTable {
  id: string
  root_page_id: string
  name: string
  config: Json<Record<string, unknown>>
  ssh_private_key: Null<Buffer>
  ssh_public_key: Null<string>
  enabled: Generated<boolean>
  wanted: BigIntegerDefault
  published: BigIntegerDefault
  target_used: Generated<boolean>
  created_by: Null<string>
  created_at: TimeDefault
}
export interface PublishOldTargetsTable {
  id: string
  site_id: string
  target: Json<Record<string, unknown>>
  ssh_private_key: Null<Buffer>
  created_at: TimeDefault
  attempts: Generated<number>
  tried_at: TimeNull
  error: Null<string>
}
export interface PublishRunsTable {
  id: string
  site_id: string
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  created_at: TimeDefault
  started_at: TimeNull
  finished_at: TimeNull
  pages: Generated<number>
  uploaded: Generated<number>
  deleted: Generated<number>
  warnings: JsonDefault<string[]>
  error: Null<string>
  wanted: Generated<number>
  full_upload: Generated<boolean>
  requested_by: Null<string>
}
export interface PublishPathsTable {
  site_id: string
  page_id: string
  path: string
  created_at: TimeDefault
  url: Null<string>
  current: Generated<boolean>
}
export interface ImportRunsTable {
  id: string
  source: string
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'
  options: Json<Record<string, unknown>>
  token: Null<Buffer>
  step: Generated<string>
  counts: JsonDefault<Record<string, number>>
  problems: JsonDefault<object[]>
  error: Null<string>
  created_by: Null<string>
  created_at: TimeDefault
  finished_at: TimeNull
  checkpoint: JSONColumnType<Record<string, unknown> | null, string | null | undefined, string | null>
  lease_until: TimeNull
}
/** Every word of all texts and titles once, see `search/words.ts`. */
export interface SearchWordsTable {
  word: string
}
export interface ImportItemsTable {
  source_system: string
  kind: 'page' | 'property' | 'alias'
  source_id: string
  page_id: string
  property_id: Null<string>
  source_edited_at: Null<string>
  source_updated_at: TimeNull
  source_updated_by: Null<string>
  imported_updated_at: TimeNull
  imported_revision: Null<number>
}

export interface DB {
  users: UsersTable
  groups: GroupsTable
  group_members: GroupMembersTable
  sessions: SessionsTable
  login_attempts: LoginAttemptsTable
  saved_changes: SavedChangesTable
  api_tokens: ApiTokensTable
  audit_log: AuditLogTable
  spaces: SpacesTable
  pages: PagesTable
  grants: GrantsTable
  page_docs: PageDocsTable
  page_links: PageLinksTable
  page_versions: PageVersionsTable
  page_pending_authors: PagePendingAuthorsTable
  comment_threads: CommentThreadsTable
  comments: CommentsTable
  comment_reactions: CommentReactionsTable
  verifications: VerificationsTable
  files: FilesTable
  known_mentions: KnownMentionsTable
  favorites: FavoritesTable
  watches: WatchesTable
  page_visits: PageVisitsTable
  notifications: NotificationsTable
  databases: DatabasesTable
  properties: PropertiesTable
  views: ViewsTable
  relations: RelationsTable
  property_log: PropertyLogTable
  events: EventsTable
  event_cursors: EventCursorsTable
  webhooks: WebhooksTable
  webhook_deliveries: WebhookDeliveriesTable
  publish_sites: PublishSitesTable
  publish_old_targets: PublishOldTargetsTable
  publish_runs: PublishRunsTable
  publish_paths: PublishPathsTable
  import_runs: ImportRunsTable
  import_items: ImportItemsTable
  search_words: SearchWordsTable
}

export type PageRow = Selectable<PagesTable>
export type UserRow = Selectable<UsersTable>
export type PropertyRow = Selectable<PropertiesTable>
