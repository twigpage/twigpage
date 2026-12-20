-- The keys that clients gave to changes which were saved. A client that got no answer sends the same change again; its
-- key tells that the change is made already and must not undo what somebody else has written since. Kept for a week.
create table saved_changes (
  user_id uuid not null references users(id) on delete cascade,
  key uuid not null,
  saved_at timestamptz not null default now(),
  primary key (user_id, key)
);
