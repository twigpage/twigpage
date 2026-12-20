-- The audit log says where a change came from: the address of the request. Null for what the server did by itself
-- (jobs, clean-up) and for entries from before this column.
alter table audit_log add column ip text;
