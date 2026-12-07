-- Time off: one row per workday off. user_id null = everyone (a company holiday). hours null = a full day
-- (the person's weekly hours / 5). batch ties together the days added at once, so a range is removed in one go.
create table time_off(id serial primary key, batch int, user_id int references users, day text not null
  check (day ~ '^\d{4}-\d{2}-\d{2}$'), hours double precision check (hours is null or (hours > 0 and hours <= 24)),
  kind text not null default 'pto' check (kind in ('holiday','pto','sick','other')), note text not null default '');
create index time_off_day on time_off(day);

-- Planned hours: how long each person is expected to spend on each project in a week (weeks start on Sunday).
create table plans(user_id int not null references users, project_id int not null references projects,
  week text not null check (week ~ '^\d{4}-\d{2}-\d{2}$'), hours double precision not null check (hours > 0 and hours <= 168),
  primary key(user_id, project_id, week));
create index plans_week on plans(week);
