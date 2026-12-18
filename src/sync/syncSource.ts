// Syncs one sheet_sources row into backlog_items, stage_events, sync_runs
// and unknown_values. All writes for one sheet are in one transaction.
import type pg from 'pg';
import type { StageId } from '../stages.js';
import type { ColumnMap } from './normalize.js';
import { parseSheet, planSync, type ExistingItem } from './plan.js';
import { friendlySheetError, type SheetReader } from './sheets.js';

export interface SourceRow {
  id: string;
  member_id: string;
  spreadsheet_id: string;
  tab_name: string;
  header_row: number;
  column_map: ColumnMap;
}

export interface SyncResult {
  sourceId: string;
  ok: boolean;
  rowsRead: number;
  rowsChanged: number;
  inserted: number;
  removed: number;
  stageEvents: number;
  skipped: number;
  unknowns: number;
  error?: string;
}

export async function loadStageMap(db: pg.Pool | pg.PoolClient, sourceId: string): Promise<Map<string, StageId>> {
  const { rows } = await db.query<{ raw_value: string; stage_id: number }>(
    'select raw_value, stage_id from stage_value_map where source_id = $1',
    [sourceId],
  );
  return new Map(rows.map((r) => [r.raw_value, r.stage_id as StageId]));
}

export async function syncSource(pool: pg.Pool, source: SourceRow, reader: SheetReader): Promise<SyncResult> {
  const result: SyncResult = {
    sourceId: source.id, ok: false, rowsRead: 0, rowsChanged: 0,
    inserted: 0, removed: 0, stageEvents: 0, skipped: 0, unknowns: 0,
  };
  const run = await pool.query<{ id: string }>('insert into sync_runs (source_id) values ($1) returning id', [source.id]);
  const runId = run.rows[0]!.id;

  const fail = async (message: string) => {
    result.error = message;
    await pool.query(
      `update sync_runs set finished_at = now(), status = 'error', error = $2, rows_read = $3 where id = $1`,
      [runId, message, result.rowsRead],
    );
    await pool.query(
      `update sheet_sources set status = 'error', last_error = $2, updated_at = now() where id = $1`,
      [source.id, message],
    );
    return result;
  };

  let values: string[][];
  try {
    values = await reader.readTab(source.spreadsheet_id, source.tab_name);
  } catch (err) {
    return fail(friendlySheetError(err));
  }

  const stageMap = await loadStageMap(pool, source.id);
  const parsed = parseSheet(values, source.header_row, source.column_map ?? {}, stageMap);
  result.rowsRead = parsed.rows.length;
  if (parsed.errors.length) return fail(parsed.errors.join(' '));

  const client = await pool.connect();
  try {
    await client.query('begin');
    const { rows: existingRows } = await client.query(
      `select id, row_key, name, faction, model_count, stage_id, raw_stage, removed_at is not null as removed
         from backlog_items where source_id = $1 for update`,
      [source.id],
    );
    const existing: ExistingItem[] = existingRows.map((r) => ({
      id: r.id, rowKey: r.row_key, name: r.name, faction: r.faction,
      modelCount: r.model_count, stage: r.stage_id, rawStage: r.raw_stage, removed: r.removed,
    }));

    const plan = planSync(parsed.rows, existing);
    if (plan.errors.length) {
      await client.query('rollback');
      return fail(plan.errors.join(' '));
    }

    for (const row of plan.inserts) {
      const ins = await client.query<{ id: string }>(
        `insert into backlog_items (member_id, source_id, row_key, name, faction, model_count, stage_id, raw_stage)
         values ($1, $2, $3, $4, $5, $6, $7, $8) returning id`,
        [source.member_id, source.id, row.rowKey, row.name, row.faction, row.count, row.stage, row.rawStage],
      );
      // First sight is logged too, so stage_at() works from day one.
      await client.query(
        `insert into stage_events (item_id, member_id, from_stage, to_stage, model_count, sync_run_id)
         values ($1, $2, null, $3, $4, $5)`,
        [ins.rows[0]!.id, source.member_id, row.stage, row.count, runId],
      );
      result.stageEvents++;
    }

    for (const c of plan.changes) {
      await client.query(
        `update backlog_items set row_key = $2, name = $3, faction = $4, model_count = $5, stage_id = $6,
                raw_stage = $7, last_seen_at = now(), removed_at = null
          where id = $1`,
        [c.item.id, c.newRowKey ?? c.item.rowKey, c.row.name, c.row.faction, c.count, c.stage,
         c.row.stage === null ? c.item.rawStage : c.row.rawStage],
      );
      if (c.stageChanged) {
        await client.query(
          `insert into stage_events (item_id, member_id, from_stage, to_stage, model_count, sync_run_id)
           values ($1, $2, $3, $4, $5, $6)`,
          [c.item.id, source.member_id, c.item.stage, c.stage, c.count, runId],
        );
        result.stageEvents++;
      }
    }

    if (plan.touched.length) {
      await client.query('update backlog_items set last_seen_at = now() where id = any($1::uuid[])', [
        plan.touched.map((t) => t.id),
      ]);
    }
    if (plan.removals.length) {
      await client.query('update backlog_items set removed_at = now() where id = any($1::uuid[])', [
        plan.removals.map((t) => t.id),
      ]);
    }

    // Unknown values: add new ones, bump last_seen on old ones, reopen if seen again.
    for (const u of parsed.unknowns) {
      await client.query(
        `insert into unknown_values (source_id, column_name, raw_value) values ($1, $2, $3)
         on conflict (source_id, column_name, raw_value)
         do update set last_seen_at = now(), resolved_at = null`,
        [source.id, u.column, u.raw],
      );
    }
    // Values no longer in the sheet are resolved on their own.
    await client.query(
      `update unknown_values set resolved_at = now()
        where source_id = $1 and resolved_at is null
          and not ((column_name, raw_value) in (select * from unnest($2::text[], $3::text[])))`,
      [source.id, parsed.unknowns.map((u) => u.column), parsed.unknowns.map((u) => u.raw)],
    );

    result.inserted = plan.inserts.length;
    result.removed = plan.removals.length;
    result.skipped = plan.skipped.length;
    result.unknowns = parsed.unknowns.length;
    result.rowsChanged = plan.inserts.length + plan.changes.length + plan.removals.length;

    const note = parsed.unknowns.length
      ? `${parsed.unknowns.length} value(s) need mapping on the mapping page.`
      : null;
    await client.query(
      `update sync_runs set finished_at = now(), status = 'ok', rows_read = $2, rows_changed = $3 where id = $1`,
      [runId, result.rowsRead, result.rowsChanged],
    );
    await client.query(
      `update sheet_sources set status = 'active', last_synced_at = now(), last_error = $2, updated_at = now()
        where id = $1`,
      [source.id, note],
    );
    await client.query('commit');
    result.ok = true;
    return result;
  } catch (err) {
    await client.query('rollback').catch(() => {});
    return fail(`Sync failed: ${(err as Error).message}`);
  } finally {
    client.release();
  }
}
