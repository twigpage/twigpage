-- A run keeps the `wanted` value of its site that it handles, whether it uploads everything again, and who asked for it.
alter table publish_runs add column wanted bigint not null default 0;
alter table publish_runs add column full_upload boolean not null default false;
alter table publish_runs add column requested_by uuid references users(id) on delete set null;

-- The address a page has now; older rows of the same page are its earlier addresses and become redirects.
alter table publish_paths add column url text;
alter table publish_paths add column current boolean not null default false;
create index on publish_paths (page_id) where current;
