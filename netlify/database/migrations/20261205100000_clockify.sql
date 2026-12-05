-- Remembers which Clockify time entry each entry here matches, so syncing never copies the same entry twice.
alter table entries add column clockify_id text;
create unique index entries_clockify on entries(clockify_id) where clockify_id is not null;
