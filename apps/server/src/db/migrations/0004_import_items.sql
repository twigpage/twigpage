-- Objects that imports created, so that a repeated import finds and updates them instead of making copies, and leaves
-- alone what people changed here since. Pages are also found by pages.source_id; properties have no such column.
create table import_items (
  source_system text not null,
  -- 'alias': another id under which old links lead to the page.
  kind text not null check (kind in ('page', 'property', 'alias')),
  -- For properties `<database page id>:<source id>`: their source ids are only unique within one database.
  source_id text not null,
  -- The page, or for properties their database.
  page_id uuid not null references pages(id) on delete cascade,
  property_id text,
  -- Last edit in the source that the object reflects; null until the import that wrote it has finished.
  source_edited_at text,
  -- Times and people of the source, applied when the import finishes (writing the content would replace them).
  source_updated_at timestamptz,
  source_updated_by uuid references users(id) on delete set null,
  -- pages.updated_at and the document revision when the import finished: anything else means a change made here.
  imported_updated_at timestamptz,
  imported_revision int,
  primary key (source_system, kind, source_id)
);
create index on import_items (page_id);
-- Old links carry the source id, but not the name of the source.
create index on import_items (source_id) where kind = 'alias';
create index on pages (source_id) where source_id is not null;

-- A run keeps its progress, so that it continues after a restart. The lease says that a worker is busy with it; a run
-- whose lease has run out lost its worker and is picked up again.
alter table import_runs add column checkpoint jsonb;
alter table import_runs add column lease_until timestamptz;
