// Everything the bot reads or writes. The bot never reads sheets.
import type pg from 'pg';
import { LEADERBOARD_SQL } from '../scoring/run.js';
import { rankLeaderboard, type ScoreParts } from '../scoring/score.js';
import type { ChallengeKind, ChallengeRules } from '../scoring/challenges.js';

type Db = pg.Pool | pg.PoolClient;

export interface Member {
  id: string;
  displayName: string;
}

export async function memberByDiscordId(db: Db, discordUserId: string): Promise<Member | null> {
  const { rows } = await db.query(
    `select id, display_name from members where discord_user_id = $1 and left_at is null`,
    [discordUserId],
  );
  return rows[0] ? { id: rows[0].id, displayName: rows[0].display_name } : null;
}

/**
 * Adds a player to the campaign, or brings back one who left, and puts them in
 * every season that hasn't closed yet. Used by /sheet so players can join alone.
 */
export async function joinMember(db: Db, discordUserId: string, displayName: string): Promise<Member> {
  const { rows } = await db.query(
    `insert into members (discord_user_id, display_name) values ($1, $2)
     on conflict (discord_user_id) do update set display_name = excluded.display_name, left_at = null
     returning id, display_name`,
    [discordUserId, displayName],
  );
  const id = rows[0].id as string;
  await db.query(
    `insert into season_members (season_year, member_id)
     select year, $1 from seasons where status <> 'closed'
     on conflict do nothing`,
    [id],
  );
  return { id, displayName: rows[0].display_name };
}

/** The season the leaderboard shows: the newest one that is not upcoming. */
export async function leaderboardYear(db: Db): Promise<number | null> {
  const { rows } = await db.query(`select year from seasons where status <> 'upcoming' order by year desc limit 1`);
  return rows[0]?.year ?? null;
}

export interface LeaderRow {
  rank: number;
  memberId: string;
  displayName: string;
  discordUserId: string;
  parts: ScoreParts;
  computedAt: Date;
}

export async function leaderboard(db: Db, year: number): Promise<LeaderRow[]> {
  const { rows } = await db.query(LEADERBOARD_SQL, [year]);
  return rankLeaderboard(
    rows.map((r) => ({
      memberId: r.member_id as string,
      displayName: r.display_name as string,
      discordUserId: r.discord_user_id as string,
      computedAt: new Date(r.computed_at),
      reachedAt: new Date(r.reached_at ?? r.computed_at),
      parts: {
        backlog: Number(r.backlog_pts),
        completion: Number(r.completion_pts),
        stageWork: Number(r.stage_work_pts),
        coverage: Number(r.coverage_pts),
        total: Number(r.total_pts),
      },
    })),
  );
}

export interface ChallengeInfo {
  id: string;
  seasonYear: number;
  month: number;
  kind: ChallengeKind;
  title: string;
  startsAt: Date;
  endsAt: Date;
  votingClosesAt: Date | null;
  status: string;
  rules: ChallengeRules;
}

function toChallenge(r: any): ChallengeInfo {
  return {
    id: r.id,
    seasonYear: r.season_year,
    month: r.month,
    kind: r.kind,
    title: r.title,
    startsAt: new Date(r.starts_at),
    endsAt: new Date(r.ends_at),
    votingClosesAt: r.voting_closes_at ? new Date(r.voting_closes_at) : null,
    status: r.status,
    rules: (r.rules ?? {}) as ChallengeRules,
  };
}

const CHALLENGE_COLS = `id, season_year, month, kind, title, starts_at, ends_at, voting_closes_at, status, rules`;

/** Challenges running now, entries or voting still open. Newest first. */
export async function liveChallenges(db: Db, now = new Date()): Promise<ChallengeInfo[]> {
  const { rows } = await db.query(
    `select ${CHALLENGE_COLS} from challenges
      where starts_at <= $1 and $1 < coalesce(voting_closes_at, ends_at)
      order by starts_at desc`,
    [now],
  );
  return rows.map(toChallenge);
}

export async function nextChallenge(db: Db, now = new Date()): Promise<ChallengeInfo | null> {
  const { rows } = await db.query(
    `select ${CHALLENGE_COLS} from challenges where starts_at > $1 order by starts_at limit 1`,
    [now],
  );
  return rows[0] ? toChallenge(rows[0]) : null;
}

export const ENTRY_KINDS: readonly ChallengeKind[] = ['painting_comp', 'speed_painting'];

/** The challenge that takes photo entries and votes now, if any. */
export async function entryChallenge(db: Db, now = new Date()): Promise<ChallengeInfo | null> {
  return (await liveChallenges(db, now)).find((c) => ENTRY_KINDS.includes(c.kind)) ?? null;
}

export interface ResultRow {
  rank: number;
  memberId: string;
  displayName: string;
  score: number;
  details: Record<string, unknown>;
}

export async function challengeResults(db: Db, challengeId: string, limit = 3): Promise<ResultRow[]> {
  const { rows } = await db.query(
    `select r.rank, r.member_id, m.display_name, r.score, r.details
       from challenge_results r join members m on m.id = r.member_id
      where r.challenge_id = $1 order by r.rank, m.display_name limit $2`,
    [challengeId, limit],
  );
  return rows.map((r) => ({
    rank: r.rank,
    memberId: r.member_id,
    displayName: r.display_name,
    score: Number(r.score),
    details: r.details,
  }));
}

// ---------------------------------------------------------------------------
// Entries and votes
// ---------------------------------------------------------------------------

export async function upsertEntry(
  db: Db,
  e: {
    challengeId: string;
    memberId: string;
    itemId: string | null;
    photoUrl: string;
    note: string | null;
    isLate: boolean;
    now: Date;
  },
): Promise<{ id: string; replaced: boolean }> {
  const { rows } = await db.query(
    `insert into challenge_entries (challenge_id, member_id, item_id, photo_url, notes, submitted_at, is_late)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (challenge_id, member_id) do update
       set item_id = excluded.item_id, photo_url = excluded.photo_url, notes = excluded.notes,
           submitted_at = excluded.submitted_at, is_late = excluded.is_late,
           discord_message_id = null, discord_channel_id = null
     returning id, (xmax <> 0) as replaced`,
    [e.challengeId, e.memberId, e.itemId, e.photoUrl, e.note, e.now, e.isLate],
  );
  const row = rows[0];
  // A new photo is a new entry: old votes no longer apply.
  if (row.replaced) await db.query(`delete from votes where entry_id = $1`, [row.id]);
  return { id: row.id, replaced: row.replaced };
}

/** Fall tournament: save (or replace) a member's army list. */
export async function upsertArmyList(
  db: Db,
  e: { challengeId: string; memberId: string; listText: string; listModels: number; paintedModels: number; now: Date },
): Promise<{ id: string; replaced: boolean }> {
  const { rows } = await db.query(
    `insert into challenge_entries (challenge_id, member_id, list_text, list_models, painted_models, submitted_at)
     values ($1, $2, $3, $4, $5, $6)
     on conflict (challenge_id, member_id) do update
       set list_text = excluded.list_text, list_models = excluded.list_models,
           painted_models = excluded.painted_models, submitted_at = excluded.submitted_at
     returning id, (xmax <> 0) as replaced`,
    [e.challengeId, e.memberId, e.listText, e.listModels, e.paintedModels, e.now],
  );
  return { id: rows[0].id, replaced: rows[0].replaced };
}

/** The running fall tournament that still takes lists, if any. */
export async function listChallenge(db: Db, now = new Date()): Promise<ChallengeInfo | null> {
  return (await liveChallenges(db, now)).find((c) => c.kind === 'fall_tournament' && now < c.endsAt) ?? null;
}

export async function setEntryMessage(db: Db, entryId: string, channelId: string, messageId: string, photoUrl?: string) {
  await db.query(
    `update challenge_entries set discord_channel_id = $2, discord_message_id = $3, photo_url = coalesce($4, photo_url)
      where id = $1`,
    [entryId, channelId, messageId, photoUrl ?? null],
  );
}

export interface EntryOption {
  id: string;
  number: number;
  displayName: string;
  model: string | null;
  memberId: string;
}

/** Entries in a challenge, numbered by when they came in. */
export async function entries(db: Db, challengeId: string): Promise<EntryOption[]> {
  const { rows } = await db.query(
    `select e.id, e.member_id, m.display_name, i.name as model,
            row_number() over (order by e.created_at, e.id) as number
       from challenge_entries e
       join members m on m.id = e.member_id
       left join backlog_items i on i.id = e.item_id
      where e.challenge_id = $1
      order by number`,
    [challengeId],
  );
  return rows.map((r) => ({
    id: r.id,
    number: Number(r.number),
    displayName: r.display_name,
    model: r.model,
    memberId: r.member_id,
  }));
}

export type VoteOutcome = 'saved' | 'updated' | 'own_entry' | 'closed' | 'not_found';

export async function castVote(
  db: Db,
  v: { entryId: string; voterId: string; score: number; now: Date },
): Promise<VoteOutcome> {
  const { rows } = await db.query(
    `select e.member_id, c.starts_at, coalesce(c.voting_closes_at, c.ends_at) as closes_at
       from challenge_entries e join challenges c on c.id = e.challenge_id where e.id = $1`,
    [v.entryId],
  );
  const e = rows[0];
  if (!e) return 'not_found';
  if (e.member_id === v.voterId) return 'own_entry';
  if (v.now >= new Date(e.closes_at)) return 'closed';
  const r = await db.query(
    `insert into votes (entry_id, voter_member_id, score, cast_at) values ($1, $2, $3, $4)
     on conflict (entry_id, voter_member_id) do update set score = excluded.score, cast_at = excluded.cast_at
     returning (xmax <> 0) as updated`,
    [v.entryId, v.voterId, v.score, v.now],
  );
  return r.rows[0].updated ? 'updated' : 'saved';
}

// ---------------------------------------------------------------------------
// Speed painting timer
// ---------------------------------------------------------------------------

export type TimerOutcome =
  | { ok: true; startedAt: Date; endedAt?: Date; totalMinutes?: number }
  | { ok: false; reason: 'already_running' | 'not_running' };

export async function startTimer(db: Db, challengeId: string, memberId: string, now: Date): Promise<TimerOutcome> {
  const r = await db.query(
    `insert into time_logs (challenge_id, member_id, started_at, source) values ($1, $2, $3, 'command')
     on conflict (challenge_id, member_id) where ended_at is null do nothing
     returning started_at`,
    [challengeId, memberId, now],
  );
  return r.rows[0] ? { ok: true, startedAt: new Date(r.rows[0].started_at) } : { ok: false, reason: 'already_running' };
}

export async function stopTimer(db: Db, challengeId: string, memberId: string, now: Date): Promise<TimerOutcome> {
  const r = await db.query(
    `update time_logs set ended_at = greatest($3, started_at + interval '1 second')
      where challenge_id = $1 and member_id = $2 and ended_at is null
      returning started_at, ended_at`,
    [challengeId, memberId, now],
  );
  if (!r.rows[0]) return { ok: false, reason: 'not_running' };
  const total = await db.query(
    `select coalesce(sum(extract(epoch from ended_at - started_at)), 0) / 60 as minutes
       from time_logs where challenge_id = $1 and member_id = $2 and ended_at is not null`,
    [challengeId, memberId],
  );
  return {
    ok: true,
    startedAt: new Date(r.rows[0].started_at),
    endedAt: new Date(r.rows[0].ended_at),
    totalMinutes: Math.round(Number(total.rows[0].minutes)),
  };
}

// ---------------------------------------------------------------------------
// Backlog lookup (for the model picker)
// ---------------------------------------------------------------------------

export async function searchBacklog(db: Db, memberId: string, text: string, limit = 25) {
  const { rows } = await db.query(
    `select id, name, faction, model_count from backlog_items
      where member_id = $1 and removed_at is null and (name ilike $2 or faction ilike $2)
      order by stage_id desc, name limit $3`,
    [memberId, `%${text.replace(/[%_\\]/g, '\\$&')}%`, limit],
  );
  return rows as { id: string; name: string; faction: string | null; model_count: number }[];
}

export async function ownsItem(db: Db, memberId: string, itemId: string): Promise<boolean> {
  if (!/^[0-9a-f-]{36}$/i.test(itemId)) return false;
  const r = await db.query(`select 1 from backlog_items where id = $1 and member_id = $2`, [itemId, memberId]);
  return (r.rowCount ?? 0) > 0;
}

// ---------------------------------------------------------------------------
// History
// ---------------------------------------------------------------------------

export async function hallOfFame(db: Db) {
  const { rows } = await db.query(`select season_year, display_name, total_pts from hall_of_fame`);
  return rows.map((r) => ({ year: r.season_year as number, displayName: r.display_name as string, total: Number(r.total_pts) }));
}

export async function seasonTop(db: Db, year: number, limit = 3) {
  const { rows } = await db.query(
    `select r.final_rank, m.display_name, r.total_pts from season_results r join members m on m.id = r.member_id
      where r.season_year = $1 order by r.final_rank, m.display_name limit $2`,
    [year, limit],
  );
  return rows.map((r) => ({ rank: r.final_rank as number, displayName: r.display_name as string, total: Number(r.total_pts) }));
}

/** Rank 1 of each closed challenge in a season, by month. */
export async function monthlyWinners(db: Db, year: number) {
  const { rows } = await db.query(
    `select c.month, c.title, string_agg(m.display_name, ', ' order by m.display_name) as winners
       from challenges c
       join challenge_results r on r.challenge_id = c.id and r.rank = 1
       join members m on m.id = r.member_id
      where c.season_year = $1 and c.status = 'closed'
      group by c.month, c.title order by c.month`,
    [year],
  );
  return rows.map((r) => ({ month: r.month as number, title: r.title as string, winners: r.winners as string }));
}

export async function seasonYears(db: Db): Promise<number[]> {
  const { rows } = await db.query(`select year from seasons where status <> 'upcoming' order by year desc`);
  return rows.map((r) => r.year);
}

// ---------------------------------------------------------------------------
// Announcements
// ---------------------------------------------------------------------------

export async function unpostedResults(db: Db): Promise<ChallengeInfo[]> {
  const { rows } = await db.query(
    `select ${CHALLENGE_COLS} from challenges where status = 'closed' and results_posted_at is null order by ends_at`,
  );
  return rows.map(toChallenge);
}

export async function markResultsPosted(db: Db, challengeId: string, now = new Date()) {
  await db.query(`update challenges set results_posted_at = $2 where id = $1`, [challengeId, now]);
}

export async function unpostedSeasons(db: Db): Promise<number[]> {
  const { rows } = await db.query(
    `select year from seasons where status = 'closed' and hall_of_fame_posted_at is null order by year`,
  );
  return rows.map((r) => r.year);
}

export async function markSeasonPosted(db: Db, year: number, now = new Date()) {
  await db.query(`update seasons set hall_of_fame_posted_at = $2 where year = $1`, [year, now]);
}
