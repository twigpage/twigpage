-- The database that the property belonged to when the change was logged; null for titles. Who may not see it learns
-- nothing about its properties from the log, also when the row has left it since. No foreign key: the log outlives it.
alter table property_log add column database_id uuid;

update property_log l set database_id = p.database_id from pages p
  where p.id = l.page_id and l.field <> 'title'
    and exists (select 1 from properties x where x.database_id = p.database_id and x.id = l.field);
-- Rows that have left their database, as long as only one can be meant. What stays null is shown to nobody.
update property_log l set database_id = x.database_id
  from (select id, min(database_id::text)::uuid as database_id from properties group by id having count(*) = 1) x
  where l.database_id is null and l.field <> 'title' and x.id = l.field;
