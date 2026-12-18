// Runs the real sync and mapping page against Postgres with a fake sheet.
// Needs TEST_DATABASE_URL pointing at a migrated, throwaway database.
import type { AddressInfo } from 'node:net';
import { createServer, type Server } from 'node:http';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SheetReader } from '../src/sync/sheets.js';
import { syncAll } from '../src/sync/index.js';
import { createApp } from '../src/web/server.js';
import { makeToken } from '../src/web/token.js';

const url = process.env.TEST_DATABASE_URL;
const SHEET = '1TestSheetIdTestSheetIdTestSheetId';

let tab: string[][] = [];
const reader: SheetReader = {
  listTabs: async () => ['Backlog'],
  readTab: async (id) => {
    if (id !== SHEET) throw Object.assign(new Error('nope'), { code: 403 });
    return tab;
  },
};

describe.skipIf(!url)('sync against Postgres', () => {
  let pool: pg.Pool;
  let server: Server;
  let base = '';
  let memberId = '';
  process.env.MAPPING_LINK_SECRET = 'test-secret-test-secret';

  const call = async (path: string, body?: unknown, token = makeToken(memberId)) => {
    const res = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', 'x-map-token': token },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, data: await res.json() as any };
  };
  const items = async () => (await pool.query(
    `select name, faction, model_count, stage_id, removed_at is not null as removed
       from backlog_items where member_id = $1 order by name`, [memberId])).rows;

  beforeAll(async () => {
    pool = new pg.Pool({ connectionString: url });
    await pool.query(`truncate members, sheet_sources, backlog_items, stage_events, sync_runs, unknown_values cascade`);
    memberId = (await pool.query(`insert into members (discord_user_id, display_name) values ('1', 'Sam') returning id`)).rows[0].id;
    server = createServer(createApp(pool, reader)).listen(0);
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    server?.close();
    await pool?.end();
  });

  it('rejects a bad link', async () => {
    expect((await call('/api/me', undefined, 'junk.junk')).status).toBe(401);
  });

  it('previews, saves, and syncs', async () => {
    tab = [
      ['Unit', 'Army', 'Qty', 'Status'],
      ['Intercessors', 'Space Marines', '10', 'Primed'],
      ['Ork Boyz', 'Orks', '20', 'In box'],
      ['Warboss', 'Orks', '', 'half done'],
    ];
    const p = await call('/api/preview', { sheet: `https://docs.google.com/spreadsheets/d/${SHEET}/edit` });
    expect(p.status).toBe(200);
    expect(p.data.columnMap).toMatchObject({ name: 'A', faction: 'B', count: 'C', stage: 'D' });
    expect(p.data.rows).toHaveLength(3);

    const g = await call('/api/guess-stages', { values: ['primed', 'in box', 'half done'] });
    expect(g.data.guesses).toEqual({ primed: 6, 'in box': 1, 'half done': null });

    const body = { spreadsheetId: SHEET, tab: 'Backlog', headerRow: 1, columnMap: p.data.columnMap, stageMap: { primed: 6, 'in box': 1 } };
    const missing = await call('/api/save', body);
    expect(missing.status).toBe(400);
    expect(missing.data.error).toMatch(/half done/);

    const ok = await call('/api/save', { ...body, stageMap: { ...body.stageMap, 'half done': 7 } });
    expect(ok.status).toBe(200);
    expect(ok.data.sync).toMatchObject({ ok: true, rowsRead: 3, inserted: 3 });
    expect(await items()).toHaveLength(3);
    const ev = await pool.query('select count(*)::int as n from stage_events where from_stage is null');
    expect(ev.rows[0].n).toBe(3);
  });

  it('logs stage changes, renames, removals and unknown values on the next sync', async () => {
    tab = [
      ['Notes', 'Unit', 'Army', 'Qty', 'Status'],          // a column was inserted
      ['', 'Intercessors', 'Space Marines', '10', 'Display ready'],
      ['', 'Big Warboss', 'Orks', '1', 'half done'],      // renamed
      ['', 'Deff Dread', 'Orks', '1', 'in box'],          // new
    ];
    const [r] = await syncAll(pool, reader);
    expect(r).toMatchObject({ ok: true, inserted: 1, removed: 1 });

    expect(await items()).toEqual([
      { name: 'Big Warboss', faction: 'Orks', model_count: 1, stage_id: 7, removed: false },
      { name: 'Deff Dread', faction: 'Orks', model_count: 1, stage_id: 1, removed: false },
      { name: 'Intercessors', faction: 'Space Marines', model_count: 10, stage_id: 6, removed: false },
      { name: 'Ork Boyz', faction: 'Orks', model_count: 20, stage_id: 1, removed: true },
    ]);
    const u = await pool.query(`select column_name, raw_value from unknown_values where resolved_at is null`);
    expect(u.rows).toEqual([{ column_name: 'stage', raw_value: 'display ready' }]);

    // Member maps the new word: next sync moves the stage and logs one event.
    const src = (await pool.query('select id from sheet_sources')).rows[0].id;
    await pool.query(`insert into stage_value_map values ($1, 'display ready', 9)`, [src]);
    await syncAll(pool, reader);
    const ev = await pool.query(
      `select e.from_stage, e.to_stage, e.model_count from stage_events e join backlog_items i on i.id = e.item_id
        where i.name = 'Intercessors' order by e.id`);
    expect(ev.rows).toEqual([
      { from_stage: null, to_stage: 6, model_count: 10 },
      { from_stage: 6, to_stage: 9, model_count: 10 },
    ]);
    expect((await pool.query(`select count(*)::int as n from unknown_values where resolved_at is null`)).rows[0].n).toBe(0);
  });

  it('marks the sheet as error and changes nothing if access is lost', async () => {
    await pool.query(`update sheet_sources set spreadsheet_id = 'gone-gone-gone-gone-gone-gone'`);
    const [r] = await syncAll(pool, reader);
    expect(r!.ok).toBe(false);
    expect(r!.error).toMatch(/Share it with/);
    const s = await pool.query('select status, last_error from sheet_sources');
    expect(s.rows[0].status).toBe('error');
    expect((await items()).filter((i) => !i.removed)).toHaveLength(3);
  });
});
