-- A change that Ben's browser sent with its key.
insert into saved_changes (user_id, key, saved_at) values
  ('10000000-0000-7000-8000-000000000002', '76000000-0000-4000-8000-000000000001', now() - interval '1 day');
