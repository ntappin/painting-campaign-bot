// Runs the scoring job and bot queries against Postgres.
// Needs TEST_DATABASE_URL pointing at a migrated, throwaway database.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seasonChallenges } from '../src/campaign/calendar.js';
import * as data from '../src/bot/data.js';
import { runScoring } from '../src/scoring/run.js';

const url = process.env.TEST_DATABASE_URL;
const YEAR = 2031; // a year no other test uses
const d = (s: string) => new Date(s);

describe.skipIf(!url)('scoring against Postgres', () => {
  let pool: pg.Pool;
  const m: Record<string, string> = {};
  let jan = '';
  let feb = '';

  async function addItem(member: string, name: string, events: [string, number, number][], faction: string | null = null) {
    const last = events[events.length - 1]!;
    const { rows } = await pool.query(
      `insert into backlog_items (member_id, row_key, name, faction, model_count, stage_id, first_seen_at)
       values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [m[member], `${name}|${Math.random()}`, name, faction, last[2], last[1], events[0]![0]],
    );
    let from: number | null = null;
    for (const [at, stage, count] of events) {
      await pool.query(
        `insert into stage_events (item_id, member_id, from_stage, to_stage, model_count, seen_at)
         values ($1, $2, $3, $4, $5, $6)`,
        [rows[0].id, m[member], from, stage, count, at],
      );
      from = stage;
    }
    return rows[0].id as string;
  }

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    // Clear any earlier run of this test.
    for (const sql of [
      `delete from votes where entry_id in (select e.id from challenge_entries e join challenges c on c.id = e.challenge_id where c.season_year = $1)`,
      `delete from time_logs where challenge_id in (select id from challenges where season_year = $1)`,
      `delete from challenge_results where challenge_id in (select id from challenges where season_year = $1)`,
      `delete from challenge_entries where challenge_id in (select id from challenges where season_year = $1)`,
      `delete from challenges where season_year = $1`,
      `delete from score_snapshots where season_year = $1`,
      `delete from season_results where season_year = $1`,
      `delete from season_members where season_year = $1`,
      `delete from seasons where year = $1`,
    ]) {
      await pool.query(sql, [YEAR]);
    }
    await pool.query(`insert into seasons (year, starts_on, ends_on) values ($1::int, make_date($1::int,1,1), make_date($1::int,12,31))`, [YEAR]);
    for (const name of ['Ana', 'Ben', 'Cy']) {
      const { rows } = await pool.query(
        `insert into members (discord_user_id, display_name) values ($1, $2) returning id`,
        [`${YEAR}-${name}-${Date.now()}`, name],
      );
      m[name] = rows[0].id;
      await pool.query(`insert into season_members (season_year, member_id) values ($1, $2)`, [YEAR, rows[0].id]);
    }
    for (const c of seasonChallenges(YEAR, 'America/Toronto')) {
      const { rows } = await pool.query(
        `insert into challenges (season_year, month, kind, title, starts_at, ends_at, voting_closes_at, rules)
         values ($1,$2,$3,$4,$5,$6,$7,$8) returning id`,
        [YEAR, c.month, c.kind, c.title, c.startsAt, c.endsAt, c.votingClosesAt, JSON.stringify(c.rules)],
      );
      if (c.month === 1) jan = rows[0].id;
      if (c.month === 2) feb = rows[0].id;
    }
    // Ana: 20 models, 10 finished in Feb. Ben: 100 in box. Cy: nothing.
    await addItem('Ana', 'Knights', [[`${YEAR - 1}-12-01T00:00Z`, 1, 10], [`${YEAR}-02-10T00:00Z`, 9, 10]]);
    await addItem('Ana', 'Archers', [[`${YEAR - 1}-12-01T00:00Z`, 6, 10]]);
    await addItem('Ben', 'Goblins', [[`${YEAR - 1}-12-01T00:00Z`, 1, 100]]);
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('runs January: entries, late entry, votes, ranking and status', async () => {
    const now = d(`${YEAR}-01-20T12:00Z`);
    const live = await data.liveChallenges(pool, now);
    expect(live.map((c) => c.id)).toContain(jan);
    const c = (await data.entryChallenge(pool, now))!;
    expect(c.kind).toBe('painting_comp');

    const ea = await data.upsertEntry(pool, { challengeId: jan, memberId: m.Ana!, itemId: null, photoUrl: 'x', note: null, isLate: false, now });
    const eb = await data.upsertEntry(pool, { challengeId: jan, memberId: m.Ben!, itemId: null, photoUrl: 'y', note: null, isLate: false, now });
    expect(ea.replaced).toBe(false);

    expect(await data.castVote(pool, { entryId: ea.id, voterId: m.Ana!, score: 5, now })).toBe('own_entry');
    expect(await data.castVote(pool, { entryId: ea.id, voterId: m.Ben!, score: 3, now })).toBe('saved');
    expect(await data.castVote(pool, { entryId: ea.id, voterId: m.Ben!, score: 4, now })).toBe('updated');
    expect(await data.castVote(pool, { entryId: eb.id, voterId: m.Ana!, score: 2, now })).toBe('saved');

    // Cy enters late, during voting week, and still counts.
    const late = d(`${YEAR}-02-03T12:00Z`);
    expect((await data.entryChallenge(pool, late))?.id).toBe(jan);
    const ec = await data.upsertEntry(pool, { challengeId: jan, memberId: m.Cy!, itemId: null, photoUrl: 'z', note: null, isLate: true, now: late });
    expect(await data.castVote(pool, { entryId: ec.id, voterId: m.Ana!, score: 5, now: late })).toBe('saved');

    await runScoring(pool, late);
    let res = await data.challengeResults(pool, jan, 5);
    expect(res.map((r) => [r.displayName, r.rank, r.score])).toEqual([
      ['Cy', 1, 5],
      ['Ana', 2, 4],
      ['Ben', 3, 2],
    ]);
    const status = await pool.query(`select status from challenges where id = $1`, [jan]);
    expect(status.rows[0].status).toBe('voting');

    // Re-entering replaces the photo and clears its votes.
    const again = await data.upsertEntry(pool, { challengeId: jan, memberId: m.Cy!, itemId: null, photoUrl: 'z2', note: null, isLate: true, now: late });
    expect(again).toEqual({ id: ec.id, replaced: true });

    // After voting closes: no more votes, challenge closed, results waiting to post.
    const after = d(`${YEAR}-02-09T12:00Z`);
    expect(await data.castVote(pool, { entryId: ea.id, voterId: m.Cy!, score: 1, now: after })).toBe('closed');
    await runScoring(pool, after);
    res = await data.challengeResults(pool, jan, 5);
    expect(res.map((r) => r.displayName)).toEqual(['Ana', 'Ben']);
    expect((await data.unpostedResults(pool)).map((c) => c.id)).toContain(jan);
    expect((await data.monthlyWinners(pool, YEAR))[0]).toMatchObject({ month: 1, winners: 'Ana' });
  });

  it('writes leaderboard snapshots only when scores change', async () => {
    const lb = await data.leaderboard(pool, YEAR);
    const ana = lb.find((r) => r.displayName === 'Ana')!;
    expect(ana.parts).toMatchObject({ backlog: 2, completion: 50 });
    const ben = lb.find((r) => r.displayName === 'Ben')!;
    expect(ben.parts.backlog).toBe(10);
    expect(lb.find((r) => r.displayName === 'Cy')!.parts.total).toBe(0);
    expect(ana.rank).toBe(1);
    const r = await runScoring(pool, d(`${YEAR}-02-09T13:00Z`));
    expect(r.snapshots).toBe(0);
  });

  it('scores February Backlog Burn from stage history', async () => {
    await runScoring(pool, d(`${YEAR}-03-02T12:00Z`));
    const res = await data.challengeResults(pool, feb, 5);
    expect(res.map((r) => [r.displayName, r.score])).toEqual([['Ana', 50]]);
  });

  it('runs the speed painting timer', async () => {
    const { rows } = await pool.query(`select id from challenges where season_year = $1 and month = 6`, [YEAR]);
    const june = rows[0].id;
    const t0 = d(`${YEAR}-06-05T18:00Z`);
    expect(await data.startTimer(pool, june, m.Ana!, t0)).toMatchObject({ ok: true });
    expect(await data.startTimer(pool, june, m.Ana!, t0)).toEqual({ ok: false, reason: 'already_running' });
    const stop = await data.stopTimer(pool, june, m.Ana!, d(`${YEAR}-06-05T18:45Z`));
    expect(stop).toMatchObject({ ok: true, totalMinutes: 45 });
    expect(await data.stopTimer(pool, june, m.Ana!, t0)).toEqual({ ok: false, reason: 'not_running' });
  });

  it('closes the season and fills the Hall of Fame', async () => {
    const r = await runScoring(pool, d(`${YEAR + 1}-01-09T12:00Z`));
    expect(r.closed).toContain(YEAR);
    const top = await data.seasonTop(pool, YEAR);
    expect(top[0]).toMatchObject({ rank: 1, displayName: 'Ana' });
    expect((await data.hallOfFame(pool)).find((h) => h.year === YEAR)?.displayName).toBe('Ana');
    expect(await data.unpostedSeasons(pool)).toContain(YEAR);
  });
});
