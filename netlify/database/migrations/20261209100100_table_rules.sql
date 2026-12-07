-- Let the database refuse impossible values, not only the code.
-- "not valid" applies each rule to every new or changed row at once; existing rows are then checked separately,
-- so old data that breaks a rule can never stop a deploy (the rule still holds for everything written from now on).
alter table weeks add constraint weeks_status check (status in ('open','submitted','approved','rejected')) not valid;
alter table weeks add constraint weeks_decided_by foreign key (decided_by) references users not valid;
alter table archived add constraint archived_kind check (kind in ('clients','tags')) not valid;
alter table rate_history add constraint rate_history_day check (from_day ~ '^\d{4}-\d{2}-\d{2}$') not valid;
alter table entries add constraint entries_day check (day ~ '^\d{4}-\d{2}-\d{2}$') not valid;
alter table entries add constraint entries_order check ("end" is null or "end" >= start) not valid;

do $$
declare c record;
begin
  for c in select conrelid::regclass t, conname from pg_constraint
           where conname in ('weeks_status','weeks_decided_by','archived_kind','rate_history_day','entries_day','entries_order') loop
    begin
      execute format('alter table %s validate constraint %I', c.t, c.conname);
    exception when others then
      raise notice 'Rule % kept for new rows only: some existing rows break it', c.conname;
    end;
  end loop;
end $$;
