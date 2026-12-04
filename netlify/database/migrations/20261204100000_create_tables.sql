-- Same tables as the local Python build. Yes/no columns stay 0/1 so both builds return the same data.
create table users(id serial primary key, name text not null, email text not null unique,
  role text not null check(role in('owner','admin','member')), can_rates int not null default 0,
  active int not null default 1);
create table rates(user_id int primary key references users, billable double precision, cost double precision);
create table clients(id serial primary key, name text not null unique);
create table projects(id serial primary key, name text not null unique, client_id int not null references clients,
  color text not null, private int not null default 0, estimate_hours double precision,
  estimate_monthly int not null default 0, custom_fields int not null default 0, active int not null default 1);
create table project_members(project_id int references projects, user_id int references users,
  primary key(project_id,user_id));
create table tasks(id serial primary key, project_id int not null references projects, name text not null);
create table tags(id serial primary key, name text not null unique);
create table entries(id serial primary key, user_id int not null references users,
  description text not null default '', project_id int references projects, task_id int references tasks,
  billable int not null default 1, start bigint not null, "end" bigint, tz int not null default 0, day text not null,
  requester text not null default '', area text not null default '');
create index entries_day on entries(day);
create index entries_user on entries(user_id, day);
create table entry_tags(entry_id int references entries on delete cascade, tag_id int references tags,
  primary key(entry_id,tag_id));
create table weeks(user_id int references users, week text, status text not null, decided_by int,
  primary key(user_id,week));
create table project_managers(project_id int references projects, user_id int references users,
  primary key(project_id,user_id));
create table team_managers(manager_id int references users, user_id int references users,
  primary key(manager_id,user_id));
create table groups_(id serial primary key, name text not null unique);
create table group_members(group_id int references groups_, user_id int references users,
  primary key(group_id,user_id));
create table field_options(field text check(field in('requester','area')), name text,
  primary key(field,name));
create table archived(kind text, id int, primary key(kind,id));
create table saved_reports(id serial primary key, user_id int not null references users, name text not null,
  settings text not null, shared int not null default 0, unique(user_id,name));
create table audit(id serial primary key, at bigint not null, user_id int not null references users,
  about_id int references users, what text not null);
