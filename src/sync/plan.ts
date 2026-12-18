// Pure sync logic: turn a sheet's cells into rows, then work out what to
// change in backlog_items. No I/O here, so it is easy to test.
import type { StageId } from '../stages.js';
import { columnToIndex, naturalKey, norm, parseCount, type ColumnMap, type Field } from './normalize.js';

export interface ParsedRow {
  sheetRow: number;          // 1-based row number in the sheet, for messages
  rowKey: string;
  usesIdColumn: boolean;
  name: string;
  faction: string | null;
  count: number | null;      // null = could not read it
  stage: StageId | null;     // null = stage text not mapped yet
  rawStage: string;
}

export interface Unknown {
  column: Field;
  raw: string;
}

export interface ParseResult {
  rows: ParsedRow[];
  unknowns: Unknown[];
  /** Fatal problems: the sync stops and nothing changes. */
  errors: string[];
  /** Where each field was found this time (may differ from the saved letter). */
  resolved: Partial<Record<Field, number>>;
}

/**
 * Finds each mapped column. If the header at the saved letter no longer
 * matches the saved header text, looks for that header elsewhere in the row,
 * so inserting or moving columns in the sheet does not break the sync.
 */
export function resolveColumns(headers: string[], map: ColumnMap): {
  resolved: Partial<Record<Field, number>>;
  errors: string[];
} {
  const resolved: Partial<Record<Field, number>> = {};
  const errors: string[] = [];
  for (const field of ['name', 'faction', 'count', 'stage', 'row_key'] as const) {
    const letter = map[field];
    if (!letter) continue;
    const saved = map.headers?.[field];
    let idx = columnToIndex(letter);
    if (saved !== undefined && norm(headers[idx]) !== norm(saved)) {
      const found = headers.findIndex((h) => norm(h) === norm(saved));
      if (found >= 0) idx = found;
      else if (field === 'name' || field === 'stage') {
        errors.push(`Can't find the "${saved}" column (${field}). Was it renamed or deleted?`);
        continue;
      }
    }
    if (idx >= 0) resolved[field] = idx;
  }
  if (resolved.name === undefined && !errors.length) errors.push('No column is mapped to the model name.');
  if (resolved.stage === undefined && !errors.length) errors.push('No column is mapped to the stage.');
  return { resolved, errors };
}

/**
 * Reads every data row under the header.
 * `values` is the whole tab as returned by the Sheets API (row 1 first).
 * `stageMap` maps normalized raw stage text to a stage id.
 */
export function parseSheet(
  values: unknown[][],
  headerRow: number,
  map: ColumnMap,
  stageMap: ReadonlyMap<string, StageId>,
): ParseResult {
  const headers = (values[headerRow - 1] ?? []).map((v) => String(v ?? ''));
  const { resolved, errors } = resolveColumns(headers, map);
  if (errors.length) return { rows: [], unknowns: [], errors, resolved };

  const cell = (row: unknown[], f: Field) => {
    const i = resolved[f];
    return i === undefined ? '' : String(row[i] ?? '').trim();
  };

  const rows: ParsedRow[] = [];
  const unknowns = new Map<string, Unknown>();
  const seen = new Map<string, number>();

  for (let r = headerRow; r < values.length; r++) {
    const row = values[r] ?? [];
    const name = cell(row, 'name');
    if (!name) continue; // blank and spacer rows are skipped

    const faction = cell(row, 'faction') || null;
    const rawStage = cell(row, 'stage');
    const stage = stageMap.get(norm(rawStage)) ?? null;
    if (stage === null) unknowns.set(`stage|${norm(rawStage)}`, { column: 'stage', raw: norm(rawStage) });

    let count: number | null = 1;
    if (resolved.count !== undefined) {
      count = parseCount(cell(row, 'count'));
      if (count === null) unknowns.set(`count|${norm(cell(row, 'count'))}`, { column: 'count', raw: norm(cell(row, 'count')) });
    }

    const id = cell(row, 'row_key');
    let rowKey = id ? `id:${norm(id)}` : naturalKey(name, faction);
    // Two rows with the same name and army: number the repeats in sheet order.
    const n = (seen.get(rowKey) ?? 0) + 1;
    seen.set(rowKey, n);
    if (n > 1) rowKey = `${rowKey}#${n}`;

    rows.push({ sheetRow: r + 1, rowKey, usesIdColumn: !!id, name, faction, count, stage, rawStage });
  }
  return { rows, unknowns: [...unknowns.values()], errors: [], resolved };
}

// ---------------------------------------------------------------------------

export interface ExistingItem {
  id: string;
  rowKey: string;
  name: string;
  faction: string | null;
  modelCount: number;
  stage: StageId;
  rawStage: string | null;
  removed: boolean;
}

export interface ItemChange {
  item: ExistingItem;
  row: ParsedRow;
  newRowKey?: string;        // set when a rename moved the item to a new key
  stage: StageId;            // stage after the change
  count: number;
  stageChanged: boolean;
  revived: boolean;          // was removed, now back in the sheet
  fieldsChanged: boolean;
}

export interface SyncPlan {
  inserts: Array<ParsedRow & { stage: StageId; count: number }>;
  changes: ItemChange[];
  removals: ExistingItem[];
  touched: ExistingItem[];   // matched with no change: only last_seen_at moves
  skipped: ParsedRow[];      // new rows with an unmapped stage: wait for mapping
  errors: string[];
}

/**
 * Matches sheet rows to stored items.
 * 1. Same row key: same item.
 * 2. A rename (name changed, no id column): if exactly one item vanished and
 *    exactly one new row has the same army, stage and count, it is the same
 *    item under a new name. Keeps its id and history.
 * 3. Items still not matched are soft deleted (removed_at). History stays.
 *    If they come back later under the same key they are revived.
 */
export function planSync(rows: ParsedRow[], existing: ExistingItem[]): SyncPlan {
  const plan: SyncPlan = { inserts: [], changes: [], removals: [], touched: [], skipped: [], errors: [] };
  const byKey = new Map(existing.map((e) => [e.rowKey, e]));
  const matched = new Set<string>();
  const newRows: ParsedRow[] = [];

  const active = existing.filter((e) => !e.removed).length;
  if (rows.length === 0 && active > 0) {
    plan.errors.push('The sheet has no rows. Nothing was removed. Check the tab and header row.');
    return plan;
  }

  const change = (item: ExistingItem, row: ParsedRow, newRowKey?: string) => {
    matched.add(item.id);
    const stage = row.stage ?? item.stage;               // unmapped text keeps the old stage
    const count = row.count ?? item.modelCount;          // unreadable count keeps the old count
    const stageChanged = stage !== item.stage;
    const fieldsChanged =
      stageChanged || count !== item.modelCount || row.name !== item.name ||
      row.faction !== item.faction || (row.stage !== null && row.rawStage !== item.rawStage) || !!newRowKey;
    if (fieldsChanged || item.removed) {
      plan.changes.push({ item, row, newRowKey, stage, count, stageChanged, revived: item.removed, fieldsChanged });
    } else {
      plan.touched.push(item);
    }
  };

  for (const row of rows) {
    const item = byKey.get(row.rowKey);
    if (item) change(item, row);
    else newRows.push(row);
  }

  // Rename detection, only between active items and rows keyed by name.
  const gone = existing.filter((e) => !e.removed && !matched.has(e.id) && !e.rowKey.startsWith('id:'));
  const sameShape = (e: ExistingItem, r: ParsedRow) =>
    norm(e.faction) === norm(r.faction) && (r.stage ?? e.stage) === e.stage && (r.count ?? e.modelCount) === e.modelCount;
  const renamed = new Set<ParsedRow>();
  for (const e of gone) {
    const cands = newRows.filter((r) => !r.usesIdColumn && !renamed.has(r) && sameShape(e, r));
    if (cands.length !== 1) continue;
    const r = cands[0]!;
    if (gone.filter((g) => !matched.has(g.id) && sameShape(g, r)).length !== 1) continue;
    renamed.add(r);
    change(e, r, r.rowKey);
  }

  for (const row of newRows) {
    if (renamed.has(row)) continue;
    if (row.stage === null) plan.skipped.push(row);
    else plan.inserts.push({ ...row, stage: row.stage, count: row.count ?? 1 });
  }

  plan.removals = existing.filter((e) => !e.removed && !matched.has(e.id));
  return plan;
}
