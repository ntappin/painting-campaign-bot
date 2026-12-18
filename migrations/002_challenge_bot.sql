-- 002_challenge_bot.sql
-- Small additions for scoring and the bot commands.

-- One entry per member per challenge. Re-entering replaces the photo.
create unique index challenge_entries_one_per_member
  on challenge_entries (challenge_id, member_id);

-- Channel of the bot's entry post, so we can link to it and refresh the photo.
alter table challenge_entries add column discord_channel_id text;

-- Set when the bot has posted the final result in the announcements channel.
alter table challenges add column results_posted_at timestamptz;

-- Set when the bot has posted the year-end Hall of Fame.
alter table seasons add column hall_of_fame_posted_at timestamptz;

-- Only one running speed timer per member per challenge.
create unique index time_logs_one_open
  on time_logs (challenge_id, member_id) where ended_at is null;
