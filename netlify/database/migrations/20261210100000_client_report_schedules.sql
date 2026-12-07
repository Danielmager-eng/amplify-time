-- Monthly client reports sent by email on the 1st. One schedule per client.
-- review: send to the admins to check and forward, instead of straight to the client's recipients.
-- last_month: the last month sent automatically, so a month is never sent twice.
create table client_report_schedules(client_id int primary key references clients, active int not null default 0,
  recipients text not null default '', review int not null default 1, entries int not null default 1,
  names int not null default 1, amounts int not null default 0, last_month text);
