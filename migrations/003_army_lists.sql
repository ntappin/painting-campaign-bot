-- 003_army_lists.sql
-- Fall tournament: each member posts the army list they played and says how
-- many of its models they painted this year. Points follow that share.
alter table challenge_entries
  add column list_text       text,
  add column list_models     integer check (list_models > 0),
  add column painted_models  integer check (painted_models >= 0),
  add constraint challenge_entries_painted_le_list
    check (painted_models is null or list_models is null or painted_models <= list_models);
