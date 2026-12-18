// Drives the slash command handlers with fake interactions against Postgres.
// Needs TEST_DATABASE_URL pointing at a migrated, throwaway database.
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ARMY_LIST_MODAL, handleAutocomplete, handleCommand, handleModal } from '../src/bot/handlers.js';
import { runScoring } from '../src/scoring/run.js';

const url = process.env.TEST_DATABASE_URL;
const YEAR = 2032;
const NOW = new Date(`${YEAR}-01-15T12:00:00Z`);

type Opts = { sub?: string; strings?: Record<string, string | null>; ints?: Record<string, number | null>; photo?: any };

function fake(commandName: string, userId: string, o: Opts = {}) {
  const sent: any[] = [];
  const i: any = {
    commandName,
    user: { id: userId },
    replied: false,
    options: {
      getSubcommand: () => o.sub,
      getString: (n: string) => o.strings?.[n] ?? null,
      getInteger: (n: string) => o.ints?.[n] ?? null,
      getAttachment: () => o.photo,
      getFocused: () => ({ name: Object.keys(o.strings ?? {})[0], value: Object.values(o.strings ?? {})[0] ?? '' }),
    },
    fields: { getTextInputValue: (n: string) => o.strings?.[n] ?? '' },
    customId: o.sub,
    showModal: async (x: any) => void sent.push({ modal: x }),
    reply: async (x: any) => {
      sent.push(x);
      return { resource: { message: { id: 'm1', channelId: 'c1', attachments: { first: () => ({ url: 'https://cdn/x.png' }) } } } };
    },
    followUp: async (x: any) => void sent.push(x),
    respond: async (x: any) => void sent.push(x),
  };
  return { i, sent };
}

describe.skipIf(!url)('bot handlers', () => {
  let pool: pg.Pool;
  const ids: Record<string, string> = {};
  const discord = (n: string) => `${YEAR}-${n}`;
  const ctx = () => ({ pool, now: () => NOW });

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    for (const sql of [
      `delete from votes where entry_id in (select e.id from challenge_entries e join challenges c on c.id = e.challenge_id where c.season_year = $1)`,
      `delete from challenge_results where challenge_id in (select id from challenges where season_year = $1)`,
      `delete from challenge_entries where challenge_id in (select id from challenges where season_year = $1)`,
      `delete from challenges where season_year = $1`,
      `delete from score_snapshots where season_year = $1`,
      `delete from season_members where season_year = $1`,
      `delete from seasons where year = $1`,
    ]) await pool.query(sql, [YEAR]);
    await pool.query(`delete from members where discord_user_id like $1`, [`${YEAR}-%`]).catch(() => {});
    await pool.query(
      `insert into seasons (year, starts_on, ends_on, status) values ($1::int, make_date($1::int,1,1), make_date($1::int,12,31), 'active')`,
      [YEAR],
    );
    for (const n of ['Ana', 'Ben']) {
      const { rows } = await pool.query(
        `insert into members (discord_user_id, display_name) values ($1, $2)
         on conflict (discord_user_id) do update set display_name = excluded.display_name returning id`,
        [discord(n), n],
      );
      ids[n] = rows[0].id;
      await pool.query(`insert into season_members values ($1, $2)`, [YEAR, rows[0].id]);
    }
    const it = await pool.query(
      `insert into backlog_items (member_id, row_key, name, faction, model_count, stage_id) values ($1, $2, 'Captain', 'Knights', 1, 9) returning id`,
      [ids.Ana, `cap-${Date.now()}`],
    );
    ids.item = it.rows[0].id;
    await pool.query(
      `insert into challenges (season_year, month, kind, title, starts_at, ends_at, voting_closes_at)
       values ($1, 1, 'painting_comp', 'January Painting Competition', $2, $3, $4)`,
      [YEAR, `${YEAR}-01-01T00:00Z`, `${YEAR}-02-01T00:00Z`, `${YEAR}-02-08T00:00Z`],
    );
  });

  afterAll(async () => {
    await pool?.end();
  });

  it('turns away people who are not members', async () => {
    const { i, sent } = fake('vote', 'stranger', { strings: { entry: 'x' }, ints: { score: 3 } });
    await handleCommand(i, ctx());
    expect(sent[0].content).toMatch(/not in the campaign/);
  });

  it('lets a new player join with /sheet', async () => {
    process.env.MAPPING_LINK_SECRET ??= 'test-secret-test-secret';
    const { i, sent } = fake('sheet', discord('Cal'));
    i.user.globalName = 'Cal';
    await handleCommand(i, ctx());
    expect(sent[0].content).toMatch(/\/map\?t=/);
    const m = await pool.query(
      `select m.display_name, sm.season_year from members m join season_members sm on sm.member_id = m.id where m.discord_user_id = $1`,
      [discord('Cal')]);
    expect(m.rows).toEqual([{ display_name: 'Cal', season_year: YEAR }]);
    // Running it again doesn't add them twice.
    await handleCommand(fake('sheet', discord('Cal')).i, ctx());
    expect((await pool.query(`select count(*)::int as n from members where discord_user_id = $1`, [discord('Cal')])).rows[0].n).toBe(1);
  });

  it('enters a photo, then lets others vote on it', async () => {
    const photo = { url: 'https://cdn/orig.png', name: 'orig.png', contentType: 'image/png' };
    const e = fake('log', discord('Ana'), { sub: 'entry', strings: { model: ids.item!, note: 'My captain' }, photo });
    await handleCommand(e.i, ctx());
    expect(e.sent[0].content).toContain('**Ana** entered **January Painting Competition**');
    expect(e.sent[0].content).toContain('Entry #1 · Captain');
    expect(e.sent[0].files[0].attachment).toBe(photo.url);
    const row = await pool.query(`select discord_message_id, photo_url from challenge_entries where member_id = $1`, [ids.Ana]);
    expect(row.rows[0]).toEqual({ discord_message_id: 'm1', photo_url: 'https://cdn/x.png' });

    // Ana can't see her own entry in the picker; Ben can.
    const acA = fake('vote', discord('Ana'), { strings: { entry: '' } });
    await handleAutocomplete(acA.i, ctx());
    expect(acA.sent[0]).toEqual([]);
    const acB = fake('vote', discord('Ben'), { strings: { entry: '' } });
    await handleAutocomplete(acB.i, ctx());
    expect(acB.sent[0][0].name).toBe('#1 Ana · Captain');

    const v = fake('vote', discord('Ben'), { strings: { entry: acB.sent[0][0].value }, ints: { score: 4 } });
    await handleCommand(v.i, ctx());
    expect(v.sent[0].content).toMatch(/Your 4 is in/);
    expect(v.sent[0].flags).toBeDefined(); // private
  });

  it('rejects files that are not images', async () => {
    const e = fake('log', discord('Ben'), { sub: 'entry', photo: { url: 'u', name: 'a.pdf', contentType: 'application/pdf' } });
    await handleCommand(e.i, ctx());
    expect(e.sent[0].content).toMatch(/attach a photo/);
  });

  it('shows the challenge leader and the leaderboard', async () => {
    await runScoring(pool, NOW);
    const c = fake('challenge', discord('Ben'));
    await handleCommand(c.i, ctx());
    expect(c.sent[0].content).toContain('🥇 Ana · 4 avg · 1 vote');
    expect(c.sent[0].content).toContain('📸 1 entry so far');
    const lb = fake('leaderboard', discord('Ben'));
    await handleCommand(lb.i, ctx());
    expect(lb.sent[0].content).toContain('Leaderboard');
  });

  it('closes entries at the deadline but keeps voting open', async () => {
    const photo = { url: 'https://cdn/late.png', name: 'late.png', contentType: 'image/png' };
    const later = { pool, now: () => new Date(`${YEAR}-02-03T12:00:00Z`) };
    const e = fake('log', discord('Ben'), { sub: 'entry', photo });
    await handleCommand(e.i, later);
    expect(e.sent[0].content).toMatch(/Entries closed/);
    const c = fake('challenge', discord('Ben'));
    await handleCommand(c.i, later);
    expect(c.sent[0].content).toContain('Entries are closed.');
  });

  it('takes a fall tournament army list through a form', async () => {
    await pool.query(
      `insert into challenges (season_year, month, kind, title, starts_at, ends_at)
       values ($1, 10, 'fall_tournament', 'Hazardous Fall Tournament', $2, $3)`,
      [YEAR, `${YEAR}-10-01T00:00Z`, `${YEAR}-11-01T00:00Z`],
    );
    const oct = { pool, now: () => new Date(`${YEAR}-10-20T12:00:00Z`) };
    const open = fake('log', discord('Ben'), { sub: 'list' });
    await handleCommand(open.i, oct);
    expect(open.sent[0].modal.data.custom_id).toBe(ARMY_LIST_MODAL);

    const bad = fake('modal', discord('Ben'), { sub: ARMY_LIST_MODAL, strings: { list: 'x', models: '10', painted: '12' } });
    await handleModal(bad.i, oct);
    expect(bad.sent[0].content).toMatch(/from 0 to 10/);

    const ok = fake('modal', discord('Ben'), { sub: ARMY_LIST_MODAL, strings: { list: '++ Army ++', models: '40', painted: '30' } });
    await handleModal(ok.i, oct);
    expect(ok.sent[0].content).toContain('30 of 40 models painted this year · 75%');

    await runScoring(pool, new Date(`${YEAR}-10-20T12:00:00Z`));
    const c = fake('challenge', discord('Ana'));
    await handleCommand(c.i, oct);
    expect(c.sent[0].content).toContain('🥇 Ben · 75% painted this year · 30/40 models');

    // Outside October the form does not open.
    const early = fake('log', discord('Ben'), { sub: 'list' });
    await handleCommand(early.i, ctx());
    expect(early.sent[0].content).toMatch(/Army lists open/);
  });

  it('only runs the timer in the speed contest', async () => {
    const t = fake('log', discord('Ana'), { sub: 'start' });
    await handleCommand(t.i, ctx());
    expect(t.sent[0].content).toMatch(/Speed Painting Contest/);
  });
});
