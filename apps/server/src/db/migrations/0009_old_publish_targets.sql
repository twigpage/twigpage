-- Earlier targets of a site where its files still lie. A row stays until the files have been removed, or until an
-- administrator decides to leave them there.
create table publish_old_targets (
  id uuid primary key,
  site_id uuid not null references publish_sites(id) on delete cascade,
  target jsonb not null,
  -- The site's key at the time of the change, sealed like the one of the site: a new key may not be known there.
  ssh_private_key bytea,
  created_at timestamptz not null default now(),
  -- Attempts to remove the files; `error` is why the last one failed.
  attempts int not null default 0,
  tried_at timestamptz,
  error text
);
create index on publish_old_targets (site_id);

-- Whether a run has ever opened the present target. If not, nothing can lie there when the target changes.
alter table publish_sites add column target_used boolean not null default false;
update publish_sites set target_used = true
  where exists (select 1 from publish_runs r where r.site_id = publish_sites.id and r.status <> 'queued');
