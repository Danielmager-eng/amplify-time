-- Rates that change over time: each row applies from its day onward, until the person's next row.
-- Today's rates are copied in as applying to all past time, so nothing changes until someone sets a new rate.
create table rate_history(user_id int not null references users, from_day text not null,
  billable double precision, cost double precision, primary key(user_id, from_day));
insert into rate_history(user_id, from_day, billable, cost) select user_id, '2000-01-01', billable, cost from rates;
