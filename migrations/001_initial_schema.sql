-- 001_initial_schema.sql
-- 2027 painting campaign: core schema.
-- Plain Postgres 15+ (works on Supabase). Runs inside one transaction.
--
-- Data flow: member Google Sheets -> sheet_sources (+ mappings) -> sync_runs
--   -> backlog_items (stable ids) -> stage_events (history) -> scoring -> bot.
-- Nothing a member owns is hard deleted: items are soft deleted with removed_at.

create extension if not exists pgcrypto;  -- gen_random_uuid()

-- ---------------------------------------------------------------------------
-- Reference data
-- ---------------------------------------------------------------------------

create table stages (
  id      smallint primary key check (id between 1 and 9),
  key     text not null unique,
  name    text not null,
  weight  smallint not null check (weight > 0)
);

insert into stages (id, key, name, weight) values
  (1, 'in_box',         'In box / printed',  1),
  (2, 'parts_cleaned',  'Parts cleaned',     1),
  (3, 'assembled',      'Assembled',         2),
  (4, 'bases_textured', 'Bases textured',    2),
  (5, 'bases_playable', 'Bases playable',    3),
  (6, 'primed',         'Primed',            3),
  (7, 'base_coated',    'Base coated',       4),
  (8, 'playable',       'Playable',          5),
  (9, 'display_ready',  'Display ready',     6);

-- One row per campaign year. Leaderboards reset each season.
create table seasons (
  year        smallint primary key check (year >= 2027),
  starts_on   date not null,
  ends_on     date not null,
  status      text not null default 'upcoming'
              check (status in ('upcoming', 'active', 'closed')),
  check (ends_on > starts_on)
);

-- ---------------------------------------------------------------------------
-- Members
-- ---------------------------------------------------------------------------

create table members (
  id               uuid primary key default gen_random_uuid(),
  discord_user_id  text not null unique,         -- Discord snowflake as text
  display_name     text not null,
  created_at       timestamptz not null default now(),
  left_at          timestamptz                   -- null = still in the club
);

-- Who takes part in which season. A member can skip a year.
create table season_members (
  season_year  smallint not null references seasons(year),
  member_id    uuid not null references members(id),
  joined_at    timestamptz not null default now(),
  primary key (season_year, member_id)
);

-- ---------------------------------------------------------------------------
-- Sheet sources and mapping (filled by the mapping web UI)
-- ---------------------------------------------------------------------------

create table sheet_sources (
  id               uuid primary key default gen_random_uuid(),
  member_id        uuid not null references members(id),
  spreadsheet_id   text not null,
  tab_name         text not null,
  header_row       integer not null default 1 check (header_row >= 1),
  -- Which sheet column feeds which field, e.g.
  -- {"name":"B","faction":"C","count":"D","stage":"E","row_key":"A"}
  -- row_key is optional; without it the key is normalized name + faction.
  column_map       jsonb not null default '{}'::jsonb,
  status           text not null default 'pending'
                   check (status in ('pending', 'active', 'paused', 'error')),
  last_synced_at   timestamptz,
  last_error       text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (spreadsheet_id, tab_name)
);
create index sheet_sources_member_idx on sheet_sources (member_id);

-- Raw stage text in a member's sheet -> one of the 9 stages.
-- Kept as rows (not JSON) so the UI can edit one value and we can enforce
-- that every target is a real stage.
create table stage_value_map (
  source_id   uuid not null references sheet_sources(id) on delete cascade,
  raw_value   text not null,              -- stored normalized: trim + lower
  stage_id    smallint not null references stages(id),
  primary key (source_id, raw_value)
);

-- Values the sync saw but could not map. The UI shows open ones to the member.
create table unknown_values (
  id             bigint generated always as identity primary key,
  source_id      uuid not null references sheet_sources(id) on delete cascade,
  column_name    text not null,           -- field name, e.g. 'stage'
  raw_value      text not null,
  first_seen_at  timestamptz not null default now(),
  last_seen_at   timestamptz not null default now(),
  resolved_at    timestamptz,
  unique (source_id, column_name, raw_value)
);

create table sync_runs (
  id            bigint generated always as identity primary key,
  source_id     uuid not null references sheet_sources(id) on delete cascade,
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  status        text not null default 'running'
                check (status in ('running', 'ok', 'error')),
  rows_read     integer,
  rows_changed  integer,
  error         text
);
create index sync_runs_source_idx on sync_runs (source_id, started_at desc);

-- ---------------------------------------------------------------------------
-- Backlog
-- ---------------------------------------------------------------------------

-- One row per line in a member's sheet. id is the stable model id: it is
-- created once and kept, matched on (source_id, row_key) at every sync.
-- A row covers model_count models (e.g. "10 Intercessors" at one stage).
create table backlog_items (
  id               uuid primary key default gen_random_uuid(),
  member_id        uuid not null references members(id),
  source_id        uuid references sheet_sources(id),   -- null = added by hand
  row_key          text not null,       -- member id column, or norm(name)|norm(faction)
  name             text not null,
  faction          text,
  model_count      integer not null default 1 check (model_count >= 0),
  stage_id         smallint not null references stages(id),
  raw_stage        text,                -- the text as it was in the sheet
  first_seen_at    timestamptz not null default now(),
  last_seen_at     timestamptz not null default now(),
  removed_at       timestamptz,         -- soft delete: gone from the sheet
  unique (source_id, row_key)
);
create index backlog_items_member_idx on backlog_items (member_id) where removed_at is null;
create index backlog_items_faction_idx on backlog_items (member_id, faction);

-- Every stage change, with time. Monthly deltas and "completion at date X"
-- come from here. The first sight of an item is logged with from_stage = null.
-- model_count is the count on the item at the time of the change.
create table stage_events (
  id            bigint generated always as identity primary key,
  item_id       uuid not null references backlog_items(id),
  member_id     uuid not null references members(id),   -- copied for fast queries
  from_stage    smallint references stages(id),
  to_stage      smallint not null references stages(id),
  model_count   integer not null check (model_count >= 0),
  seen_at       timestamptz not null default now(),
  sync_run_id   bigint references sync_runs(id),
  check (from_stage is distinct from to_stage)
);
create index stage_events_member_time_idx on stage_events (member_id, seen_at);
create index stage_events_item_time_idx on stage_events (item_id, seen_at);

-- ---------------------------------------------------------------------------
-- Challenges (monthly)
-- ---------------------------------------------------------------------------

create table challenges (
  id                uuid primary key default gen_random_uuid(),
  season_year       smallint not null references seasons(year),
  month             smallint not null check (month between 1 and 12),
  kind              text not null check (kind in (
                      'painting_comp',     -- Jan, Aug
                      'backlog_burn',      -- Feb
                      'progress_check',    -- Mar, Nov
                      'basing',            -- Apr
                      'priming',           -- May
                      'speed_painting',    -- Jun
                      'build',             -- Jul
                      'table_time',        -- Sep
                      'fall_tournament',   -- Oct
                      'display_push'       -- Dec
                    )),
  title             text not null,
  starts_at         timestamptz not null,
  ends_at           timestamptz not null,
  voting_closes_at  timestamptz,
  rules             jsonb not null default '{}'::jsonb,  -- per-kind settings
  status            text not null default 'scheduled'
                    check (status in ('scheduled', 'open', 'voting', 'closed')),
  announced_message_id text,
  check (ends_at > starts_at),
  unique (season_year, month)
);

create table challenge_entries (
  id                  uuid primary key default gen_random_uuid(),
  challenge_id        uuid not null references challenges(id),
  member_id           uuid not null references members(id),
  item_id             uuid references backlog_items(id),
  photo_url           text,
  notes               text,
  discord_message_id  text,
  submitted_at        timestamptz not null default now(),
  is_late             boolean not null default false,  -- late still counts for that month
  created_at          timestamptz not null default now()
);
create index challenge_entries_challenge_idx on challenge_entries (challenge_id);

-- Speed painting: /log start and stop, or times pulled from chat logs.
create table time_logs (
  id                  bigint generated always as identity primary key,
  entry_id            uuid references challenge_entries(id) on delete cascade,
  challenge_id        uuid not null references challenges(id),
  member_id           uuid not null references members(id),
  started_at          timestamptz not null,
  ended_at            timestamptz,
  source              text not null default 'command' check (source in ('command', 'chat_log', 'admin')),
  discord_message_id  text,
  check (ended_at is null or ended_at > started_at)
);
create index time_logs_member_idx on time_logs (challenge_id, member_id);

-- Anonymous 1-5 votes. Voter ids are stored to stop double voting but are
-- never shown. Members cannot vote on their own entry (trigger below).
create table votes (
  entry_id         uuid not null references challenge_entries(id) on delete cascade,
  voter_member_id  uuid not null references members(id),
  score            smallint not null check (score between 1 and 5),
  cast_at          timestamptz not null default now(),
  primary key (entry_id, voter_member_id)
);

create function votes_no_self_vote() returns trigger language plpgsql as $$
begin
  if exists (select 1 from challenge_entries e
             where e.id = new.entry_id and e.member_id = new.voter_member_id) then
    raise exception 'members cannot vote on their own entry';
  end if;
  return new;
end $$;

create trigger votes_no_self_vote
  before insert or update on votes
  for each row execute function votes_no_self_vote();

-- September Table Time: games played with models from the backlog.
create table games_played (
  id                  bigint generated always as identity primary key,
  member_id           uuid not null references members(id),
  item_id             uuid references backlog_items(id),
  played_at           timestamptz not null default now(),
  notes               text,
  discord_message_id  text
);
create index games_played_member_idx on games_played (member_id, played_at);

-- Winners and placings per challenge.
create table challenge_results (
  challenge_id  uuid not null references challenges(id),
  member_id     uuid not null references members(id),
  rank          smallint not null check (rank >= 1),
  score         numeric,
  details       jsonb not null default '{}'::jsonb,
  primary key (challenge_id, member_id)
);

-- ---------------------------------------------------------------------------
-- Scores and Hall of Fame
-- ---------------------------------------------------------------------------

-- Each scoring run writes one row per member. The bot reads the latest.
-- Four parts, max 100 each, total max 400.
create table score_snapshots (
  id               bigint generated always as identity primary key,
  season_year      smallint not null references seasons(year),
  member_id        uuid not null references members(id),
  computed_at      timestamptz not null default now(),
  backlog_pts      numeric(6,2) not null check (backlog_pts between 0 and 100),
  completion_pts   numeric(6,2) not null check (completion_pts between 0 and 100),
  stage_work_pts   numeric(6,2) not null check (stage_work_pts between 0 and 100),
  coverage_pts     numeric(6,2) not null check (coverage_pts between 0 and 100),
  total_pts        numeric(6,2) generated always as
                   (backlog_pts + completion_pts + stage_work_pts + coverage_pts) stored
);
create index score_snapshots_latest_idx on score_snapshots (season_year, member_id, computed_at desc);

-- Final standings, frozen when a season closes. Rank 1 rows are the Hall of Fame.
create table season_results (
  season_year      smallint not null references seasons(year),
  member_id        uuid not null references members(id),
  final_rank       smallint not null check (final_rank >= 1),
  backlog_pts      numeric(6,2) not null,
  completion_pts   numeric(6,2) not null,
  stage_work_pts   numeric(6,2) not null,
  coverage_pts     numeric(6,2) not null,
  total_pts        numeric(6,2) not null,
  primary key (season_year, member_id)
);
create index season_results_rank_idx on season_results (season_year, final_rank);

-- ---------------------------------------------------------------------------
-- Views the bot and scoring read
-- ---------------------------------------------------------------------------

-- Current leaderboard: latest snapshot per member.
create view current_scores as
select distinct on (s.season_year, s.member_id)
       s.season_year, s.member_id, m.display_name, m.discord_user_id,
       s.backlog_pts, s.completion_pts, s.stage_work_pts, s.coverage_pts,
       s.total_pts, s.computed_at
from score_snapshots s
join members m on m.id = s.member_id
order by s.season_year, s.member_id, s.computed_at desc;

-- Stage of every item at any moment: use stage_at(item, ts).
create function stage_at(p_item uuid, p_at timestamptz) returns smallint
language sql stable as $$
  select to_stage from stage_events
  where item_id = p_item and seen_at <= p_at
  order by seen_at desc, id desc
  limit 1
$$;

-- Hall of Fame: every past winner.
create view hall_of_fame as
select r.season_year, r.member_id, m.display_name, r.total_pts
from season_results r
join members m on m.id = r.member_id
where r.final_rank = 1
order by r.season_year desc;
