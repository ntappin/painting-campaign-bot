// Sheet sync worker. Every SYNC_INTERVAL_MINUTES (default 15) it reads each
// active member sheet and updates the database.
//   npm run sync           run forever
//   npm run sync -- --once run one pass and exit
import 'dotenv/config';
import type pg from 'pg';
import { closePool, getPool } from '../db.js';
import { googleSheetReader, type SheetReader } from './sheets.js';
import { syncSource, type SourceRow, type SyncResult } from './syncSource.js';

/** One pass over every sheet that is set up. Sheets in error are retried. */
export async function syncAll(pool: pg.Pool, reader: SheetReader): Promise<SyncResult[]> {
  const { rows } = await pool.query<SourceRow>(
    `select s.id, s.member_id, s.spreadsheet_id, s.tab_name, s.header_row, s.column_map
       from sheet_sources s join members m on m.id = s.member_id
      where s.status in ('active', 'error') and m.left_at is null
      order by s.last_synced_at nulls first`,
  );
  const results: SyncResult[] = [];
  // One at a time: 50 sheets is well under Google's 60 reads a minute.
  for (const source of rows) results.push(await syncSource(pool, source, reader));
  return results;
}

/** Syncs one sheet now, e.g. right after a member saves their mapping. */
export async function syncOne(pool: pg.Pool, reader: SheetReader, sourceId: string): Promise<SyncResult | null> {
  const { rows } = await pool.query<SourceRow>(
    `select id, member_id, spreadsheet_id, tab_name, header_row, column_map from sheet_sources where id = $1`,
    [sourceId],
  );
  return rows[0] ? syncSource(pool, rows[0], reader) : null;
}

function log(results: SyncResult[]) {
  const ok = results.filter((r) => r.ok).length;
  console.log(`[sync ${new Date().toISOString()}] ${ok}/${results.length} sheets ok, ` +
    `${results.reduce((n, r) => n + r.rowsChanged, 0)} rows changed`);
  for (const r of results.filter((r) => !r.ok)) console.log(`  ${r.sourceId}: ${r.error}`);
}

async function main() {
  const pool = getPool();
  const reader = googleSheetReader();
  const minutes = Number(process.env.SYNC_INTERVAL_MINUTES ?? 15) || 15;

  if (process.argv.includes('--once')) {
    log(await syncAll(pool, reader));
    await closePool();
    return;
  }

  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  while (!stopping) {
    const started = Date.now();
    try {
      log(await syncAll(pool, reader));
    } catch (err) {
      console.error('[sync] pass failed:', err);
    }
    const wait = Math.max(0, minutes * 60_000 - (Date.now() - started));
    const until = Date.now() + wait;
    while (!stopping && Date.now() < until) await new Promise((r) => setTimeout(r, Math.min(1000, until - Date.now())));
  }
  await closePool();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
