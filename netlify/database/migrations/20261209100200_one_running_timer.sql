-- One running timer per person, enforced by the database, so two clicks at the same moment cannot start two.
-- If someone already has two running (possible before this rule), the rule waits rather than stopping the deploy.
do $$
begin
  create unique index entries_one_running on entries(user_id) where "end" is null;
exception when unique_violation then
  raise notice 'Someone has two running timers; stop one, and the next deploy adds this rule';
end $$;
