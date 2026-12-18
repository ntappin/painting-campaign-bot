// Mapping web page: a member links their Google Sheet, says which column is
// which, and maps their stage words to the 9 stages.
//   npm run web
import 'dotenv/config';
import { createServer, type IncomingMessage, type RequestListener, type ServerResponse } from 'node:http';
import type pg from 'pg';
import { getPool } from '../db.js';
import { STAGES, type StageId } from '../stages.js';
import { syncOne } from '../sync/index.js';
import {
  FIELDS, columnToIndex, guessColumnMap, guessStage, indexToColumn, norm, parseSpreadsheetId, type ColumnMap, type Field,
} from '../sync/normalize.js';
import { resolveColumns } from '../sync/plan.js';
import { friendlySheetError, googleSheetReader, serviceAccountEmail, type SheetReader } from '../sync/sheets.js';
import { PAGE_HTML } from './page.js';
import { verifyToken } from './token.js';

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const MAX_BODY = 256 * 1024;
const MAX_ROWS = 2000;

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'Request too large.');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new HttpError(400, 'Bad JSON.');
  }
}

function send(res: ServerResponse, status: number, body: unknown, type = 'application/json') {
  res.writeHead(status, {
    'content-type': type === 'application/json' ? 'application/json; charset=utf-8' : type,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
  res.end(type === 'application/json' ? JSON.stringify(body) : String(body));
}

interface Member { id: string; display_name: string }

export function createApp(pool: pg.Pool, reader: SheetReader): RequestListener {
  async function auth(req: IncomingMessage): Promise<Member> {
    const token = String(req.headers['x-map-token'] ?? '');
    const memberId = token ? verifyToken(token) : null;
    if (!memberId) throw new HttpError(401, 'This link has expired. Run /sheet in Discord for a new one.');
    const { rows } = await pool.query<Member>(
      'select id, display_name from members where id = $1 and left_at is null', [memberId]);
    if (!rows[0]) throw new HttpError(403, 'You are not in the campaign yet.');
    return rows[0];
  }

  async function readSheet(spreadsheetId: string, tab: string) {
    try {
      return await reader.readTab(spreadsheetId, tab);
    } catch (err) {
      throw new HttpError(400, friendlySheetError(err));
    }
  }

  /** GET /api/me: what this member has saved so far. */
  async function me(member: Member) {
    const { rows } = await pool.query(
      `select id, spreadsheet_id, tab_name, header_row, column_map, status, last_synced_at, last_error
         from sheet_sources where member_id = $1 order by created_at limit 1`, [member.id]);
    const source = rows[0] ?? null;
    let stageMap: Record<string, number> = {};
    let unknowns: unknown[] = [];
    if (source) {
      const m = await pool.query('select raw_value, stage_id from stage_value_map where source_id = $1', [source.id]);
      stageMap = Object.fromEntries(m.rows.map((r) => [r.raw_value, r.stage_id]));
      unknowns = (await pool.query(
        `select column_name, raw_value from unknown_values where source_id = $1 and resolved_at is null`,
        [source.id])).rows;
    }
    return {
      name: member.display_name,
      botEmail: serviceAccountEmail(),
      stages: STAGES.map((s) => ({ id: s.id, name: s.name })),
      fields: FIELDS,
      source, stageMap, unknowns,
    };
  }

  /** POST /api/preview: read the sheet and suggest a mapping. */
  async function preview(member: Member, body: Record<string, unknown>) {
    const spreadsheetId = parseSpreadsheetId(String(body.sheet ?? ''));
    if (!spreadsheetId) throw new HttpError(400, "That doesn't look like a Google Sheets link.");
    let tabs: string[];
    try {
      tabs = await reader.listTabs(spreadsheetId);
    } catch (err) {
      throw new HttpError(400, friendlySheetError(err));
    }
    const tab = typeof body.tab === 'string' && tabs.includes(body.tab) ? body.tab : tabs[0];
    if (!tab) throw new HttpError(400, 'That sheet has no tabs.');

    const values = (await readSheet(spreadsheetId, tab)).slice(0, MAX_ROWS);
    // Header row: what the member picked, else the first row with 2+ filled cells.
    let headerRow = Number(body.headerRow) || 0;
    if (headerRow < 1 || headerRow > values.length) {
      headerRow = Math.max(1, values.findIndex((r) => r.filter((c) => c.trim()).length >= 2) + 1);
    }
    const headers = values[headerRow - 1] ?? [];
    const width = Math.max(headers.length, ...values.map((r) => r.length), 0);
    const columns = Array.from({ length: width }, (_, i) => ({ letter: indexToColumn(i), header: headers[i] ?? '' }));

    // Reuse the saved mapping when it is the same sheet and tab.
    const saved = await pool.query(
      `select id, column_map from sheet_sources where member_id = $1 and spreadsheet_id = $2 and tab_name = $3`,
      [member.id, spreadsheetId, tab]);
    let columnMap: ColumnMap = guessColumnMap(headers);
    const savedMap: ColumnMap | undefined = saved.rows[0]?.column_map;
    if (savedMap && Object.keys(savedMap).length) {
      // Columns may have moved since saving: point the letters at where the headers are now.
      const { resolved } = resolveColumns(headers, savedMap);
      columnMap = { headers: savedMap.headers ?? {} };
      for (const [f, i] of Object.entries(resolved)) columnMap[f as Field] = indexToColumn(i);
    }
    const savedStages = new Map<string, number>();
    if (saved.rows[0]) {
      const m = await pool.query('select raw_value, stage_id from stage_value_map where source_id = $1', [saved.rows[0].id]);
      for (const r of m.rows) savedStages.set(r.raw_value, r.stage_id);
    }

    return {
      spreadsheetId, tabs, tab, headerRow, columns,
      rows: values.slice(headerRow, headerRow + MAX_ROWS),
      columnMap,
      savedStages: Object.fromEntries(savedStages),
    };
  }

  /** POST /api/guess-stages: best guess for each distinct stage word. */
  function guessStages(body: Record<string, unknown>) {
    const values = Array.isArray(body.values) ? body.values.slice(0, 500).map(String) : [];
    return { guesses: Object.fromEntries(values.map((v) => [norm(v), guessStage(v)])) };
  }

  /** POST /api/save: store the mapping, then sync this sheet right away. */
  async function save(member: Member, body: Record<string, unknown>) {
    const spreadsheetId = parseSpreadsheetId(String(body.spreadsheetId ?? ''));
    const tab = String(body.tab ?? '');
    const headerRow = Math.trunc(Number(body.headerRow));
    if (!spreadsheetId || !tab || !(headerRow >= 1)) throw new HttpError(400, 'Missing sheet, tab or header row.');

    const raw = (body.columnMap ?? {}) as Record<string, unknown>;
    const values = await readSheet(spreadsheetId, tab);
    const headers = values[headerRow - 1] ?? [];
    const columnMap: ColumnMap = { headers: {} };
    const usedCols = new Set<string>();
    for (const f of FIELDS) {
      const letter = typeof raw[f] === 'string' ? (raw[f] as string).toUpperCase() : '';
      if (!letter) continue;
      if (columnToIndex(letter) < 0) throw new HttpError(400, `Bad column for ${f}.`);
      if (usedCols.has(letter)) throw new HttpError(400, `Column ${letter} is used twice.`);
      usedCols.add(letter);
      columnMap[f] = letter;
      columnMap.headers![f] = headers[columnToIndex(letter)] ?? '';
    }
    if (!columnMap.name) throw new HttpError(400, 'Pick the column with the model or unit name.');
    if (!columnMap.stage) throw new HttpError(400, 'Pick the column with the stage.');

    // Stage words: every word in the sheet must point at one of the 9 stages.
    const stageIn = (body.stageMap ?? {}) as Record<string, unknown>;
    const stageMap = new Map<string, StageId>();
    for (const [k, v] of Object.entries(stageIn)) {
      const id = Number(v);
      if (id >= 1 && id <= 9) stageMap.set(norm(k), id as StageId);
    }
    const nameIdx = columnToIndex(columnMap.name);
    const stageIdx = columnToIndex(columnMap.stage);
    const missing = new Set<string>();
    for (const row of values.slice(headerRow)) {
      if (!String(row[nameIdx] ?? '').trim()) continue;
      const v = norm(row[stageIdx]);
      if (!stageMap.has(v)) missing.add(v);
    }
    if (missing.size) {
      throw new HttpError(400, `Pick a stage for: ${[...missing].map((v) => v || '(blank)').join(', ')}`);
    }

    const client = await pool.connect();
    let sourceId: string;
    try {
      await client.query('begin');
      const taken = await client.query(
        'select member_id from sheet_sources where spreadsheet_id = $1 and tab_name = $2', [spreadsheetId, tab]);
      if (taken.rows[0] && taken.rows[0].member_id !== member.id) {
        throw new HttpError(409, 'Another member already linked this tab.');
      }
      // One sheet per member: update theirs if they have one.
      const existing = await client.query<{ id: string; spreadsheet_id: string; tab_name: string }>(
        'select id, spreadsheet_id, tab_name from sheet_sources where member_id = $1 order by created_at limit 1 for update',
        [member.id]);
      const prev = existing.rows[0];
      if (prev) {
        sourceId = prev.id;
        if (prev.spreadsheet_id !== spreadsheetId || prev.tab_name !== tab) {
          // A different sheet: old items are not in it, so the next sync would
          // remove them all. Detach them instead; history stays with the member.
          await client.query(
            `update backlog_items set removed_at = coalesce(removed_at, now()), source_id = null,
                    row_key = row_key || '~' || id where source_id = $1`, [sourceId]);
        }
        await client.query(
          `update sheet_sources set spreadsheet_id = $2, tab_name = $3, header_row = $4, column_map = $5,
                  status = 'active', last_error = null, updated_at = now() where id = $1`,
          [sourceId, spreadsheetId, tab, headerRow, columnMap]);
      } else {
        const ins = await client.query<{ id: string }>(
          `insert into sheet_sources (member_id, spreadsheet_id, tab_name, header_row, column_map, status)
           values ($1, $2, $3, $4, $5, 'active') returning id`,
          [member.id, spreadsheetId, tab, headerRow, columnMap]);
        sourceId = ins.rows[0]!.id;
      }
      await client.query('delete from stage_value_map where source_id = $1', [sourceId]);
      for (const [rawValue, stageId] of stageMap) {
        await client.query('insert into stage_value_map (source_id, raw_value, stage_id) values ($1, $2, $3)',
          [sourceId, rawValue, stageId]);
      }
      await client.query(
        `update unknown_values set resolved_at = now()
          where source_id = $1 and resolved_at is null and column_name = 'stage' and raw_value = any($2::text[])`,
        [sourceId, [...stageMap.keys()]]);
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
    const result = await syncOne(pool, reader, sourceId);
    return { saved: true, sourceId, sync: result };
  }

  return async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://x');
      if (req.method === 'GET' && (url.pathname === '/map' || url.pathname === '/')) {
        return send(res, 200, PAGE_HTML, 'text/html; charset=utf-8');
      }
      if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { ok: true });
      if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'Not found.');

      const member = await auth(req);
      if (req.method === 'GET' && url.pathname === '/api/me') return send(res, 200, await me(member));
      if (req.method !== 'POST') throw new HttpError(405, 'Method not allowed.');
      const body = await readJson(req);
      if (url.pathname === '/api/preview') return send(res, 200, await preview(member, body));
      if (url.pathname === '/api/guess-stages') return send(res, 200, guessStages(body));
      if (url.pathname === '/api/save') return send(res, 200, await save(member, body));
      throw new HttpError(404, 'Not found.');
    } catch (err) {
      if (err instanceof HttpError) return send(res, err.status, { error: err.message });
      console.error('[web]', err);
      return send(res, 500, { error: 'Something went wrong. Try again.' });
    }
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.WEB_PORT ?? 3000);
  createServer(createApp(getPool(), googleSheetReader())).listen(port, () => {
    console.log(`mapping page on http://localhost:${port}/map`);
  });
}
