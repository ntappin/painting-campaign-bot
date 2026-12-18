// Creates a season and its 12 challenges, and adds every current member.
// Usage: npm run seed-season -- 2027 America/Toronto
// Safe to re-run: existing challenges keep their dates and rules.
import 'dotenv/config';
import { closePool, getPool } from '../src/db.js';
import { seasonChallenges } from '../src/campaign/calendar.js';

const year = Number(process.argv[2] ?? 2027);
const timeZone = process.argv[3] ?? process.env.CAMPAIGN_TZ ?? 'America/Toronto';
if (!Number.isInteger(year) || year < 2027) throw new Error('Give a year, 2027 or later.');
new Intl.DateTimeFormat('en-US', { timeZone }); // throws on a bad zone

const pool = getPool();
await pool.query(
  `insert into seasons (year, starts_on, ends_on) values ($1::int, make_date($1::int, 1, 1), make_date($1::int, 12, 31))
   on conflict (year) do nothing`,
  [year],
);
const members = await pool.query(
  `insert into season_members (season_year, member_id)
   select $1, id from members where left_at is null
   on conflict do nothing`,
  [year],
);
let added = 0;
for (const c of seasonChallenges(year, timeZone)) {
  const r = await pool.query(
    `insert into challenges (season_year, month, kind, title, starts_at, ends_at, voting_closes_at, rules)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (season_year, month) do nothing`,
    [year, c.month, c.kind, c.title, c.startsAt, c.endsAt, c.votingClosesAt, JSON.stringify(c.rules)],
  );
  added += r.rowCount ?? 0;
}
console.log(`Season ${year} (${timeZone}): ${added} challenges added, ${members.rowCount} members added.`);
await closePool();
