-- Moving off Clockify. Once Amplify Time is the master, an entry deleted here is remembered until its copy in
-- Clockify has been deleted too (so the hourly copy can tell a deletion here from a new entry made in Clockify).
create table clockify_deleted(clockify_id text primary key, at bigint not null);
-- When each person last used the app, for the switch-over checklist ("who has not signed in yet").
alter table users add column last_seen bigint;
