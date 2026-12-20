create extension if not exists pg_trgm;
create extension if not exists unaccent;

-- People and access ---------------------------------------------------------------------------------------------------

create table users (
  id uuid primary key,
  kind text not null default 'person' check (kind in ('person', 'service')),
  issuer text,
  subject text,
  email text,
  name text not null,
  avatar_url text,
  is_admin boolean not null default false,
  disabled_at timestamptz,
  owner_id uuid references users(id),
  settings jsonb not null default '{}',
  created_at timestamptz not null default now(),
  last_seen_at timestamptz,
  unique (issuer, subject),
  check ((kind = 'person') = (issuer is not null and subject is not null)),
  check ((kind = 'service') = (owner_id is not null))
);

create table groups (
  id uuid primary key,
  name text not null unique,
  external_id text unique,
  created_at timestamptz not null default now()
);

create table group_members (
  group_id uuid not null references groups(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  source text not null check (source in ('manual', 'provider')),
  primary key (group_id, user_id)
);
create index on group_members (user_id);

create table sessions (
  id uuid primary key,
  token_hash text not null unique,
  user_id uuid not null references users(id) on delete cascade,
  csrf_token text not null,
  user_agent text,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index on sessions (user_id);

create table login_attempts (
  state_hash text primary key,
  data jsonb not null,
  expires_at timestamptz not null
);

create table api_tokens (
  id uuid primary key,
  user_id uuid not null references users(id) on delete cascade,
  name text not null,
  token_hash text not null unique,
  prefix text not null,
  scope text not null check (scope in ('read', 'write')),
  created_by uuid not null references users(id),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  last_used_at timestamptz,
  revoked_at timestamptz
);
create index on api_tokens (user_id);

create table audit_log (
  id uuid primary key,
  at timestamptz not null default now(),
  actor_id uuid references users(id),
  agent boolean not null default false,
  action text not null,
  target_kind text,
  target_id text,
  data jsonb not null default '{}'
);
create index on audit_log (at desc);

-- Tree ----------------------------------------------------------------------------------------------------------------

create table spaces (
  id uuid primary key,
  name text not null,
  icon text,
  description text,
  language regconfig not null default 'simple',
  position text collate "C" not null,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  deleted_at timestamptz
);

create table pages (
  id uuid primary key,
  space_id uuid not null references spaces(id),
  parent_id uuid references pages(id),
  position text collate "C" not null,
  kind text not null default 'page' check (kind in ('page', 'database')),
  -- Set when the page is a row: then parent_id is the same database.
  database_id uuid references pages(id),
  is_template boolean not null default false,
  title text not null default '',
  icon text,
  cover text,
  full_width boolean not null default false,
  link_only boolean not null default false,
  properties jsonb not null default '{}',
  row_number bigint,
  -- The page has its own grants instead of inheriting them.
  restricted boolean not null default false,
  -- Nearest page (itself included) with its own grants, otherwise the space. Permission checks compare only this.
  access_root uuid not null,
  source_system text,
  source_id text,
  created_by uuid references users(id),
  created_by_agent boolean not null default false,
  created_at timestamptz not null default now(),
  updated_by uuid references users(id),
  updated_by_agent boolean not null default false,
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  deleted_by uuid references users(id),
  -- The page whose deletion put this page into the trash.
  deleted_root uuid,
  unique (source_system, source_id),
  check (database_id is null or database_id = parent_id),
  check (parent_id <> id)
);
create index on pages (space_id, parent_id, position);
create index on pages (parent_id, position);
create index on pages (access_root);
create index on pages (database_id) where database_id is not null and deleted_at is null;
create index on pages (updated_at desc) where deleted_at is null;
create index on pages (deleted_root) where deleted_at is not null;
create index on pages using gin (properties jsonb_path_ops) where database_id is not null;
create index on pages using gin (title gin_trgm_ops);

-- target_id is the id of a space or a page.
create table grants (
  target_id uuid not null,
  subject_kind text not null check (subject_kind in ('everyone', 'user', 'group')),
  subject_id uuid,
  role text not null check (role in ('view', 'comment', 'edit', 'full')),
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  unique nulls not distinct (target_id, subject_kind, subject_id),
  check ((subject_kind = 'everyone') = (subject_id is null))
);
create index on grants (subject_kind, subject_id);

-- Content -------------------------------------------------------------------------------------------------------------

create table page_docs (
  page_id uuid primary key references pages(id) on delete cascade,
  ydoc bytea not null,
  revision bigint not null default 1,
  schema_version int not null,
  -- Derived from the document. Nothing may read these columns to decide or write something.
  search_text text not null default '',
  search_vector tsvector not null default ''::tsvector,
  derive_version int not null default 0,
  updated_at timestamptz not null default now()
);
create index on page_docs using gin (search_vector);
create index on page_docs using gin (search_text gin_trgm_ops);
create index on page_docs (derive_version);

-- Derived from the document as well.
create table page_links (
  from_page uuid not null references pages(id) on delete cascade,
  -- No foreign key: a document may point to a page that has been deleted for good.
  to_page uuid not null,
  from_block text not null,
  to_block text,
  kind text not null check (kind in ('link', 'mention', 'embed'))
);
create index on page_links (from_page);
create index on page_links (to_page);

create table page_versions (
  id uuid primary key,
  page_id uuid not null references pages(id) on delete cascade,
  created_at timestamptz not null default now(),
  kind text not null check (kind in ('auto', 'named', 'before_restore', 'before_import', 'before_agent')),
  name text,
  title text not null,
  icon text,
  properties jsonb not null default '{}',
  ydoc bytea not null,
  schema_version int not null,
  revision bigint not null,
  -- [{"userId": "...", "agent": false}]
  authors jsonb not null default '[]',
  created_by uuid references users(id)
);
create index on page_versions (page_id, created_at desc);

-- People who changed a page since its last version.
create table page_pending_authors (
  page_id uuid not null references pages(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  agent boolean not null,
  first_at timestamptz not null default now(),
  last_at timestamptz not null default now(),
  primary key (page_id, user_id, agent)
);

create table comment_threads (
  id uuid primary key,
  page_id uuid not null references pages(id) on delete cascade,
  block_id text,
  quote text,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolved_by uuid references users(id)
);
create index on comment_threads (page_id);

create table comments (
  id uuid primary key,
  thread_id uuid not null references comment_threads(id) on delete cascade,
  author_id uuid references users(id),
  agent boolean not null default false,
  body text,
  created_at timestamptz not null default now(),
  edited_at timestamptz,
  deleted_at timestamptz
);
create index on comments (thread_id, created_at);

create table comment_reactions (
  comment_id uuid not null references comments(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  emoji text not null,
  created_at timestamptz not null default now(),
  primary key (comment_id, emoji, user_id)
);

create table verifications (
  page_id uuid primary key references pages(id) on delete cascade,
  owner_id uuid references users(id),
  verified_at timestamptz,
  verified_by uuid references users(id),
  expires_at timestamptz,
  reminded_at timestamptz
);
create index on verifications (expires_at);

create table files (
  id uuid primary key,
  page_id uuid not null references pages(id),
  storage_key text not null unique,
  name text not null,
  mime text not null,
  size_bytes bigint not null,
  sha256 text not null,
  width int,
  height int,
  source_id text,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  -- Set when no document, version or property uses the file any more, or the page was deleted for good.
  unused_since timestamptz
);
create index on files (page_id);
create index on files (unused_since) where unused_since is not null;

create table favorites (
  user_id uuid not null references users(id) on delete cascade,
  page_id uuid not null references pages(id) on delete cascade,
  position text collate "C" not null,
  primary key (user_id, page_id)
);

create table watches (
  user_id uuid not null references users(id) on delete cascade,
  page_id uuid not null references pages(id) on delete cascade,
  primary key (user_id, page_id)
);
create index on watches (page_id);

create table page_visits (
  user_id uuid not null references users(id) on delete cascade,
  page_id uuid not null references pages(id) on delete cascade,
  visited_at timestamptz not null default now(),
  primary key (user_id, page_id)
);
create index on page_visits (user_id, visited_at desc);

create table notifications (
  id uuid primary key,
  user_id uuid not null references users(id) on delete cascade,
  kind text not null,
  page_id uuid references pages(id) on delete cascade,
  thread_id uuid references comment_threads(id) on delete cascade,
  block_id text,
  actor_id uuid references users(id),
  agent boolean not null default false,
  excerpt text not null default '',
  -- Prevents the same notification twice, for example for a mention that is saved again.
  dedupe_key text,
  created_at timestamptz not null default now(),
  read_at timestamptz,
  emailed_at timestamptz,
  unique (user_id, dedupe_key)
);
create index on notifications (user_id, created_at desc);

-- Databases -----------------------------------------------------------------------------------------------------------

create table databases (
  page_id uuid primary key references pages(id) on delete cascade,
  default_template_id uuid references pages(id) on delete set null,
  next_row_number bigint not null default 1
);

create table properties (
  database_id uuid not null references databases(page_id) on delete cascade,
  id text not null,
  name text not null,
  description text,
  type text not null,
  config jsonb not null default '{}',
  internal boolean not null default false,
  position text collate "C" not null,
  created_at timestamptz not null default now(),
  deleted_at timestamptz,
  primary key (database_id, id)
);

create table views (
  id uuid primary key,
  database_id uuid not null references databases(page_id) on delete cascade,
  name text not null,
  type text not null,
  config jsonb not null default '{}',
  position text collate "C" not null,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);
create index on views (database_id, position);

-- One row per link. For a two-way relation only the older of both properties is stored here; the other one reads the
-- same rows from the opposite direction.
create table relations (
  database_id uuid not null,
  property_id text not null,
  from_page uuid not null references pages(id) on delete cascade,
  to_page uuid not null references pages(id) on delete cascade,
  created_at timestamptz not null default now(),
  primary key (database_id, property_id, from_page, to_page),
  foreign key (database_id, property_id) references properties(database_id, id) on delete cascade
);
create index on relations (to_page);
create index on relations (from_page);

create table property_log (
  id uuid primary key,
  page_id uuid not null references pages(id) on delete cascade,
  -- `title` or a property id. No foreign key: the log outlives a deleted property.
  field text not null,
  field_name text not null,
  actor_id uuid references users(id),
  agent boolean not null default false,
  at timestamptz not null default now(),
  old_value jsonb,
  new_value jsonb
);
create index on property_log (page_id, at desc);

-- Integrations --------------------------------------------------------------------------------------------------------

-- Every change, written in the transaction that makes it. Webhooks and publishing read from here, so nothing is lost
-- when the process stops between the change and its handling.
create table events (
  seq bigint generated always as identity primary key,
  -- Transactions can commit in another order than their numbers. Consumers therefore read only rows with
  -- xid < pg_snapshot_xmin(pg_current_snapshot()), in the order (xid, seq), see core/outbox.ts.
  xid xid8 not null default pg_current_xact_id(),
  type text not null,
  page_id uuid,
  space_id uuid,
  data jsonb not null,
  actor_id uuid,
  agent boolean not null default false,
  created_at timestamptz not null default now()
);
create index on events (created_at);
create index on events (xid, seq);

-- Place of the last event a consumer has handled, in the order (xid, seq).
create table event_cursors (
  consumer text primary key,
  xid xid8 not null default '0',
  seq bigint not null
);

create table webhooks (
  id uuid primary key,
  owner_id uuid not null references users(id) on delete cascade,
  name text not null,
  url text not null,
  secret bytea not null,
  events text[] not null,
  scope_id uuid,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  last_success_at timestamptz,
  last_error_at timestamptz,
  last_error text
);

create table webhook_deliveries (
  id uuid primary key,
  webhook_id uuid not null references webhooks(id) on delete cascade,
  event_seq bigint not null,
  event text not null,
  body jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'delivered', 'failed')),
  attempts int not null default 0,
  response_status int,
  error text,
  created_at timestamptz not null default now(),
  finished_at timestamptz,
  unique (webhook_id, event_seq)
);
create index on webhook_deliveries (webhook_id, created_at desc);

create table publish_sites (
  id uuid primary key,
  root_page_id uuid not null references pages(id),
  name text not null,
  -- Everything in PublishSite that is not a column here.
  config jsonb not null,
  ssh_private_key bytea,
  ssh_public_key text,
  enabled boolean not null default true,
  -- Raised by every relevant change. A run stores the value it has handled.
  wanted bigint not null default 1,
  published bigint not null default 0,
  created_by uuid references users(id),
  created_at timestamptz not null default now()
);

create table publish_runs (
  id uuid primary key,
  site_id uuid not null references publish_sites(id) on delete cascade,
  status text not null check (status in ('queued', 'running', 'succeeded', 'failed')),
  created_at timestamptz not null default now(),
  started_at timestamptz,
  finished_at timestamptz,
  pages int not null default 0,
  uploaded int not null default 0,
  deleted int not null default 0,
  warnings jsonb not null default '[]',
  error text
);
create index on publish_runs (site_id, created_at desc);

-- Every address a page ever had on a site, for redirects after renaming.
create table publish_paths (
  site_id uuid not null references publish_sites(id) on delete cascade,
  page_id uuid not null,
  path text not null,
  created_at timestamptz not null default now(),
  primary key (site_id, path)
);
create index on publish_paths (site_id, page_id);

create table import_runs (
  id uuid primary key,
  source text not null,
  status text not null check (status in ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  options jsonb not null,
  token bytea,
  step text not null default '',
  counts jsonb not null default '{}',
  problems jsonb not null default '[]',
  error text,
  created_by uuid references users(id),
  created_at timestamptz not null default now(),
  finished_at timestamptz
);
