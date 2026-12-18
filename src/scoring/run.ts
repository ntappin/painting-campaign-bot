// The scoring job: reads the DB, runs the pure scoring functions, writes
// score_snapshots, challenge_results and challenge status. Safe to run often.
import type pg from 'pg';
import type { StageId } from '../stages.js';
import { computeChallenge, type ChallengeKind, type ChallengeRules } from './challenges.js';
import { scoreBacklog } from './score.js';
import type { ItemHistory } from './timeline.js';

type Db = pg.Pool | pg.PoolClient;

export interface Season {
  year: number;
  startsOn: Date;
  endsOn: Date;
  status: string;
}

/** The season that covers `now`, else the latest one that is marked active. */
export async function currentSeason(db: Db, now = new Date()): Promise<Season | null> {
  const { rows } = await db.query(
    `select year, starts_on, ends_on, status from seasons
      where status <> 'closed' and (status = 'active' or $1::date between starts_on and ends_on)
      order by year desc limit 1`,
    [now],
  );
  const r = rows[0];
  return r ? { year: r.year, startsOn: new Date(r.starts_on), endsOn: new Date(r.ends_on), status: r.status } : null;
}

export async function seasonMemberIds(db: Db, year: number): Promise<string[]> {
  const { rows } = await db.query<{ member_id: string }>(
    `select sm.member_id from season_members sm join members m on m.id = sm.member_id
      where sm.season_year = $1 and m.left_at is null`,
    [year],
  );
  return rows.map((r) => r.member_id);
}

export async function loadItemHistories(db: Db, memberIds: readonly string[]): Promise<ItemHistory[]> {
  if (memberIds.length === 0) return [];
  const { rows } = await db.query(
    `select i.id, i.member_id, i.faction, i.removed_at,
            coalesce(json_agg(json_build_object('to', e.to_stage, 'n', e.model_count, 'at', e.seen_at)
                     order by e.seen_at, e.id) filter (where e.id is not null), '[]') as events
       from backlog_items i
       left join stage_events e on e.item_id = i.id
      where i.member_id = any($1::uuid[])
      group by i.id`,
    [memberIds],
  );
  return rows.map((r) => ({
    itemId: r.id,
    memberId: r.member_id,
    faction: r.faction,
    removedAt: r.removed_at ? new Date(r.removed_at) : null,
    events: (r.events as { to: number; n: number; at: string }[]).map((e) => ({
      toStage: e.to as StageId,
      modelCount: e.n,
      seenAt: new Date(e.at),
    })),
  }));
}

/** Write a score snapshot for each season member whose score changed. Returns how many were written. */
export async function updateScores(db: Db, season: Season): Promise<number> {
  const memberIds = await seasonMemberIds(db, season.year);
  if (memberIds.length === 0) return 0;
  const { rows: items } = await db.query<{ member_id: string; model_count: number; stage_id: StageId }>(
    `select member_id, model_count, stage_id from backlog_items
      where member_id = any($1::uuid[]) and removed_at is null`,
    [memberIds],
  );
  const { rows: latest } = await db.query(
    `select member_id, backlog_pts, completion_pts, stage_work_pts, coverage_pts
       from current_scores where season_year = $1`,
    [season.year],
  );
  const prev = new Map(latest.map((r) => [r.member_id as string, r]));
  let written = 0;
  for (const memberId of memberIds) {
    const parts = scoreBacklog(
      items.filter((i) => i.member_id === memberId).map((i) => ({ modelCount: i.model_count, stage: i.stage_id })),
    );
    const p = prev.get(memberId);
    if (
      p &&
      Number(p.backlog_pts) === parts.backlog &&
      Number(p.completion_pts) === parts.completion &&
      Number(p.stage_work_pts) === parts.stageWork &&
      Number(p.coverage_pts) === parts.coverage
    ) {
      continue;
    }
    await db.query(
      `insert into score_snapshots (season_year, member_id, backlog_pts, completion_pts, stage_work_pts, coverage_pts)
       values ($1, $2, $3, $4, $5, $6)`,
      [season.year, memberId, parts.backlog, parts.completion, parts.stageWork, parts.coverage],
    );
    written++;
  }
  return written;
}

export function challengeStatus(
  c: { startsAt: Date; endsAt: Date; votingClosesAt: Date | null },
  now: Date,
): 'scheduled' | 'open' | 'voting' | 'closed' {
  if (now < c.startsAt) return 'scheduled';
  if (now < c.endsAt) return 'open';
  if (c.votingClosesAt && now < c.votingClosesAt) return 'voting';
  return 'closed';
}

/** Recompute results for every started, not yet closed challenge in the season. */
export async function updateChallenges(db: Db, season: Season, now = new Date()): Promise<string[]> {
  const { rows } = await db.query(
    `select id, kind, starts_at, ends_at, voting_closes_at, rules, status
       from challenges where season_year = $1 and status <> 'closed' and starts_at <= $2`,
    [season.year, now],
  );
  const memberIds = await seasonMemberIds(db, season.year);
  let items: ItemHistory[] | undefined;
  const touched: string[] = [];

  for (const c of rows) {
    const kind = c.kind as ChallengeKind;
    const startsAt = new Date(c.starts_at);
    const endsAt = new Date(c.ends_at);
    const votingClosesAt = c.voting_closes_at ? new Date(c.voting_closes_at) : null;
    const asOf = now < endsAt ? now : endsAt;

    const needsItems = !['painting_comp', 'speed_painting', 'fall_tournament'].includes(kind);
    if (needsItems) items ??= await loadItemHistories(db, memberIds);

    // One query at a time: this may run on a single client in a transaction.
    const entries = await db.query(
      `select id, member_id, submitted_at, list_models, painted_models from challenge_entries where challenge_id = $1`,
      [c.id],
    );
    const votes = await db.query(
      `select v.entry_id, v.score from votes v join challenge_entries e on e.id = v.entry_id
        where e.challenge_id = $1`,
      [c.id],
    );
    const timeLogs = await db.query(`select member_id, started_at, ended_at from time_logs where challenge_id = $1`, [c.id]);
    const games =
      kind === 'table_time'
        ? await db.query(`select member_id, item_id, played_at from games_played where member_id = any($1::uuid[])`, [memberIds])
        : { rows: [] as any[] };

    const results = computeChallenge({
      kind,
      startsAt,
      endsAt,
      seasonStart: season.startsOn,
      asOf,
      rules: c.rules as ChallengeRules,
      memberIds,
      items: needsItems ? items : [],
      entries: entries.rows.map((e) => ({
        id: e.id,
        memberId: e.member_id,
        submittedAt: new Date(e.submitted_at),
        listModels: e.list_models,
        paintedModels: e.painted_models,
      })),
      votes: votes.rows.map((v) => ({ entryId: v.entry_id, score: v.score })),
      timeLogs: timeLogs.rows.map((t) => ({
        memberId: t.member_id,
        startedAt: new Date(t.started_at),
        endedAt: t.ended_at ? new Date(t.ended_at) : null,
      })),
      games: games.rows.map((g) => ({ memberId: g.member_id, itemId: g.item_id, playedAt: new Date(g.played_at) })),
    });

    await db.query(`delete from challenge_results where challenge_id = $1`, [c.id]);
    for (const r of results) {
      await db.query(
        `insert into challenge_results (challenge_id, member_id, rank, score, details) values ($1, $2, $3, $4, $5)`,
        [c.id, r.memberId, r.rank, r.score, JSON.stringify(r.details)],
      );
    }
    const status = challengeStatus({ startsAt, endsAt, votingClosesAt }, now);
    if (status !== c.status) await db.query(`update challenges set status = $2 where id = $1`, [c.id, status]);
    touched.push(c.id);
  }
  return touched;
}

/** Freeze the final standings into season_results and close the season. */
export async function closeSeason(db: Db, year: number): Promise<void> {
  await db.query(`delete from season_results where season_year = $1`, [year]);
  await db.query(
    `insert into season_results (season_year, member_id, final_rank, backlog_pts, completion_pts,
                                 stage_work_pts, coverage_pts, total_pts)
     select season_year, member_id,
            rank() over (order by total_pts desc, stage_work_pts desc, reached_at asc),
            backlog_pts, completion_pts, stage_work_pts, coverage_pts, total_pts
       from (${LEADERBOARD_SQL}) lb`,
    [year],
  );
  await db.query(`update seasons set status = 'closed' where year = $1`, [year]);
}

/**
 * Latest score per member with reached_at = when they first hit that total.
 * $1 = season year.
 */
export const LEADERBOARD_SQL = `
  select cs.*,
         (select min(s.computed_at) from score_snapshots s
           where s.season_year = cs.season_year and s.member_id = cs.member_id
             and s.total_pts >= cs.total_pts
             and s.computed_at > coalesce((select max(s2.computed_at) from score_snapshots s2
                                            where s2.season_year = cs.season_year and s2.member_id = cs.member_id
                                              and s2.total_pts < cs.total_pts), '-infinity')) as reached_at
    from current_scores cs
   where cs.season_year = $1`;

/**
 * One full scoring pass, in a transaction. Handles every season that has
 * started and is not closed, oldest first, so last year gets its final
 * results and closes even after the new year begins.
 */
export async function runScoring(
  pool: pg.Pool,
  now = new Date(),
): Promise<{ seasons: number[]; snapshots: number; challenges: number; closed: number[] }> {
  const client = await pool.connect();
  const out = { seasons: [] as number[], snapshots: 0, challenges: 0, closed: [] as number[] };
  try {
    await client.query('begin');
    const { rows } = await client.query(
      `select year, starts_on, ends_on, status from seasons
        where status <> 'closed' and starts_on <= $1::date order by year`,
      [now],
    );
    for (const r of rows) {
      const season: Season = { year: r.year, startsOn: new Date(r.starts_on), endsOn: new Date(r.ends_on), status: r.status };
      if (season.status === 'upcoming') {
        await client.query(`update seasons set status = 'active' where year = $1`, [season.year]);
      }
      out.seasons.push(season.year);
      out.snapshots += await updateScores(client, season);
      out.challenges += (await updateChallenges(client, season, now)).length;
      // ends_on is the last day; close once the next day has started and
      // every challenge (votes included) is closed.
      const closeAt = new Date(season.endsOn.getTime() + 24 * 3600 * 1000);
      const open = await client.query(
        `select 1 from challenges where season_year = $1 and status <> 'closed' limit 1`,
        [season.year],
      );
      if (now >= closeAt && open.rowCount === 0) {
        await closeSeason(client, season.year);
        out.closed.push(season.year);
      }
    }
    await client.query('commit');
    return out;
  } catch (err) {
    await client.query('rollback');
    throw err;
  } finally {
    client.release();
  }
}
