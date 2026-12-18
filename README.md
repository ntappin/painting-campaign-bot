# Painting campaign bot (2027)

Discord bot for the club's yearly painting campaign.

## Stack
- Node 22 + TypeScript
- discord.js v14 (slash commands)
- Postgres (Supabase works; plain SQL, no ORM)
- Google Sheets API, read-only, via a service account
- vitest for tests

## How data flows
Member Google Sheets -> mapping UI -> sync every 15 min -> Postgres -> scoring -> bot.
The bot only reads the database. It never reads sheets.

## Setup
Running it on a Synology NAS with Docker? Follow [deploy/nas/SETUP.md](deploy/nas/SETUP.md) instead.

1. `npm install`
2. Copy `.env.example` to `.env` and fill it in.
3. `npm run migrate` (applies `migrations/*.sql` once each)
4. `npm run register-commands`
5. `npm run dev`

## Layout
- `migrations/001_initial_schema.sql`: all tables, seeds the 9 stages
- `src/bot/`: Discord client and slash commands
- `src/sync/`: Google Sheets sync (`npm run sync`, every 15 min; `-- --once` for one pass)
- `src/web/`: mapping page where members link their sheet (`npm run web`)
- `src/scoring/`: score parts and challenge winners (pure functions), plus the scoring job (`run.ts`)
- `src/campaign/calendar.ts`: the 12 monthly challenges and how their dates are set
- `src/stages.ts`: the 9 stages and weights

## Key tables
| Table | What it holds |
|---|---|
| `stages` | 9 stages, weights 1,1,2,2,3,3,4,5,6 |
| `seasons`, `season_members` | one row per year, who plays |
| `members` | Discord user id and name |
| `sheet_sources` | a member's sheet, tab, header row, column map, sync status |
| `stage_value_map` | sheet text -> stage 1-9, per sheet |
| `unknown_values` | text the sync could not map |
| `sync_runs` | each sync: rows read, rows changed, error |
| `backlog_items` | stable id per sheet row, model count, stage, faction, soft delete |
| `stage_events` | every stage change with time (monthly deltas) |
| `challenges`, `challenge_entries`, `challenge_results` | monthly challenges |
| `votes` | anonymous 1-5 votes, no self votes |
| `time_logs` | speed painting times |
| `games_played` | Table Time games |
| `score_snapshots` | each scoring run, 4 parts of 100 |
| `season_results` | frozen final standings; rank 1 = Hall of Fame |

Views: `current_scores`, `hall_of_fame`. Function: `stage_at(item, time)`.

## Sheet mapping and sync
1. A member runs `/sheet` in Discord. The bot replies privately with
   `mappingLink(memberId)` from `src/web/token.ts` (valid 24 hours).
2. On the page they share the sheet with the service account email (Viewer),
   paste the link, pick the tab and header row, confirm which column is the
   name, army, count, stage and (optional) ID, and pick a stage for every
   stage word in their sheet. Saving syncs the sheet right away.
3. `npm run sync` then re-reads every linked sheet every 15 minutes.

Rules the sync follows:
- Rows are matched by the member's ID column if they map one, else by name + army.
  Same name + army twice: the repeats get `#2`, `#3` in sheet order.
- Renames: if one item vanished and one new row has the same army, stage and
  count, it is treated as a rename and keeps its id and history.
- Deleted rows are soft deleted (`removed_at`). If they come back they are revived.
- Columns that move are found again by their header text.
- A stage word with no mapping is logged in `unknown_values`. Existing items keep
  their old stage; new rows wait until the member maps the word.
- If the sheet can't be read, or reads empty, nothing changes and the source is
  marked `error` with a plain message. It is retried every pass.
- Every stage change, and the first sight of each item, is a `stage_events` row.

## Scoring and bot commands
Scoring runs inside the bot every `SYNC_INTERVAL_MINUTES` (turn off with
`RUN_SCORING=false` and use `npm run score` on a timer instead). Each pass:
- writes a `score_snapshots` row for each member whose score changed,
- recomputes `challenge_results` for every started challenge and moves its
  status: scheduled -> open -> voting (voted challenges only) -> closed,
- closes a season once its last day is over and every challenge is closed,
  freezing `season_results` (the Hall of Fame).
The bot then posts each newly closed challenge, and each closed season, in
`ANNOUNCE_CHANNEL_ID`.

Before January: `npm run migrate`, then `npm run seed-season -- 2027 <time zone>`
(e.g. `America/Toronto`). It creates the season, the 12 challenges at local
midnight, and adds every current member. Re-running it changes nothing.

Score (max 400, 100 per part):
- Backlog size: 1 point per whole 10 models, max 100.
- Completion: % of models at Display ready.
- Stage work: weighted stage points / (27 x models).
- Coverage: average over the 9 stages of % of models that reached each.
- Ties: higher stage work, then who reached the total first.

Challenge winners (`src/scoring/challenges.ts`, settings in `challenges.rules`):
| Kind | Winner |
|---|---|
| painting_comp (Jan, Aug) | best average vote; ties: more votes, then earlier entry. Entries are due at the deadline, then 5 days of voting. Late entries are taken during voting (`lateEntries: true`, seeded for Jan and Aug). `minVotes` (default 1) |
| backlog_burn (Feb) | biggest gain in completion % over the month |
| progress_check (Mar, Nov) | most models taken to Playable since the season start |
| basing (Apr) | 2 pts per model reaching Bases textured, 3 per Bases playable |
| priming / build / display_push | most models reaching Primed / Assembled / Display ready in the month |
| speed_painting (Jun) | `timeWeight` x time score + rest x vote score; fastest = 100. Seeded at 0.4 (quality 60, time 40); 0.5 if unset |
| table_time (Sep to Dec) | most unique models played in `games_played` this season |
| fall_tournament (Oct) | % of models in the army list played that the member painted this year (`/log list`: paste list, models in list, models painted). Ties: bigger list. Points scale TBD |
Models added to a sheet mid-month start from the stage they were first seen at,
so adding already painted models earns nothing.

Commands:
- `/leaderboard`: top 10 with the 4 parts, plus your own row.
- `/challenge`: every running challenge, deadline, entries and top 3.
- `/log entry photo: [model:] [note:]`: enter the painting or speed contest.
  The bot reposts the photo. Entering again replaces the photo and clears its votes.
- `/log start`, `/log stop`: speed contest timer (can pause and resume).
- `/log list`: fall tournament army list (opens a form).
- `/vote entry: score:`: 1-5, private, can be changed until voting ends. No self votes.
- `/history [year:]`: Hall of Fame and monthly winners.
- `/sheet`: private link to the sheet mapping page.

Tests: `TEST_DATABASE_URL=postgres://... npm test` also runs the database tests
against a migrated throwaway database (they truncate tables).
