-- A run of the publishing of 0005 with what it handles, and the present address of Booking.
insert into publish_runs (id, site_id, status, created_at, started_at, finished_at, pages, uploaded, deleted, warnings,
    wanted, full_upload, requested_by) values
  ('73000000-0000-7000-8000-000000000004', '72000000-0000-7000-8000-000000000001', 'succeeded', '2026-03-05 09:00+00',
    '2026-03-05 09:00:01+00', '2026-03-05 09:00:30+00', 3, 0, 0, '[]', 4, true, '10000000-0000-7000-8000-000000000001');
update publish_paths set current = true, url = 'https://travel.example.com/travel-rules/booking'
  where page_id = '40000000-0000-7000-8000-000000000002';
