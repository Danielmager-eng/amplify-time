-- A group's team managers see and approve the time of everyone in that group, as in Clockify.
create table group_managers(group_id int not null references groups_, user_id int not null references users,
  primary key(group_id, user_id));
