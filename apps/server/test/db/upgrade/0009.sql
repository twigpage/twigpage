-- Travel guide moved to another folder; the files in the old one wait for removal.
insert into publish_old_targets (id, site_id, target, ssh_private_key, created_at, attempts, tried_at, error) values
  ('75000000-0000-7000-8000-000000000001', '72000000-0000-7000-8000-000000000001',
    '{"kind": "folder", "path": "trips"}',
    null, '2026-03-06 09:00+00', 1, '2026-03-06 09:01+00', 'The folder cannot be written');
