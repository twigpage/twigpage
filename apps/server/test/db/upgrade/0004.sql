-- The import that created Booking, as 0004 records it, and a run that a restart interrupted.
insert into import_items (source_system, kind, source_id, page_id, property_id, source_edited_at, source_updated_at,
    source_updated_by, imported_updated_at, imported_revision) values
  ('markdown', 'page', 'booking.md', '40000000-0000-7000-8000-000000000002', null, '2026-01-10T17:00:00Z',
    '2026-01-10 17:00+00', '10000000-0000-7000-8000-000000000004', '2026-01-11 09:00+00', 1),
  ('markdown', 'alias', 'booking', '40000000-0000-7000-8000-000000000002', null, null, null, null, null, null);
insert into import_runs (id, source, status, options, step, counts, created_by, created_at, checkpoint,
    lease_until) values
  ('74000000-0000-7000-8000-000000000003', 'markdown', 'running', '{"spaceId": "30000000-0000-7000-8000-000000000001"}',
    'pages', '{"pages": 12}', '10000000-0000-7000-8000-000000000001', '2026-03-04 08:00+00', '{"done": 12}',
    '2026-03-04 08:05+00');
