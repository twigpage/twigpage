-- Every foreign key that points to a page or a comment thread needs an index: deleting a page for good looks for rows
-- that refer to it, once per page. Without an index each of these lookups reads the whole table, while all other
-- changes to the tree wait.
create index on favorites (page_id);
create index on page_visits (page_id);
create index on notifications (page_id);
create index on notifications (thread_id) where thread_id is not null;
create index on databases (default_template_id) where default_template_id is not null;
-- The existing index on pages (database_id) leaves out deleted rows.
create index on pages (database_id) where database_id is not null;
