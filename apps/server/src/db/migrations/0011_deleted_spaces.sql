-- Administrators see the deleted spaces, restore them or delete them for good. So far only the audit log says who
-- deleted a space.
alter table spaces add column deleted_by uuid references users(id);
update spaces set deleted_by = (
    select actor_id from audit_log where action = 'space.deleted' and target_id = spaces.id::text order by at desc limit 1)
  where deleted_at is not null;

-- Set once a space is being deleted for good. A job removes its pages in portions and the space itself at the end, so a
-- space with this mark is never shown again, also not when the job was interrupted.
alter table spaces add column purging_since timestamptz;
