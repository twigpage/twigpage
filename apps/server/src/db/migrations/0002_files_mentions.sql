-- Files outlive a page that is deleted for good: they wait in storage for FILE_RETENTION_DAYS, so that a restored older
-- database still finds them. Without a page nobody can open them; the daily clean-up marks and later deletes them.
alter table files alter column page_id drop not null;
alter table files drop constraint files_page_id_fkey;
alter table files add constraint files_page_id_fkey foreign key (page_id) references pages(id) on delete set null;
create index on files (created_at);

-- Mentions of people in page content that are known already: notified, or present when the page was created (copies
-- and imports). A mention is announced only once per page, block and person.
create table known_mentions (
  page_id uuid not null references pages(id) on delete cascade,
  block_id text not null,
  user_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (page_id, block_id, user_id)
);

-- The notification producer reads every stored event from the start.
insert into event_cursors (consumer, seq) select 'notifications', coalesce(max(seq), 0) from events
on conflict do nothing;
