// Pure helpers for reading member sheets: column letters, value cleanup,
// row keys and best guesses for the mapping page. No I/O here.
import { STAGES, type StageId } from '../stages.js';

/** The fields a member maps sheet columns to. */
export const FIELDS = ['name', 'faction', 'count', 'stage', 'row_key'] as const;
export type Field = (typeof FIELDS)[number];
export const REQUIRED_FIELDS: readonly Field[] = ['name', 'stage'];

/**
 * Stored in sheet_sources.column_map. Letters say where each field is.
 * `headers` remembers the header text at save time, so if the member inserts
 * or moves a column the sync can find it again by its header.
 */
export interface ColumnMap {
  name?: string;
  faction?: string;
  count?: string;
  stage?: string;
  row_key?: string;
  headers?: Partial<Record<Field, string>>;
}

/** Trim, lower case, squash inner spaces. Used for stage values and keys. */
export function norm(value: unknown): string {
  return String(value ?? '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

/** 0 -> A, 25 -> Z, 26 -> AA. */
export function indexToColumn(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/** A -> 0, AA -> 26. Returns -1 if not a column letter. */
export function columnToIndex(col: string): number {
  if (!/^[A-Za-z]{1,3}$/.test(col)) return -1;
  let n = 0;
  for (const ch of col.toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

/** Pulls the spreadsheet id out of a pasted link, or accepts a bare id. */
export function parseSpreadsheetId(input: string): string | null {
  const s = input.trim();
  const m = s.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]{20,})/);
  if (m) return m[1]!;
  if (/^[a-zA-Z0-9_-]{20,}$/.test(s)) return s;
  return null;
}

/**
 * Model count from a cell. Blank means 1 model. "10", "10x", "x10" and
 * "10 models" all read as 10. Returns null when it can't be read.
 */
export function parseCount(value: unknown): number | null {
  const s = norm(value);
  if (s === '') return 1;
  const m = s.match(/^x?\s*(\d{1,5})\s*(x|models?|minis?)?$/);
  if (!m) return null;
  return Number(m[1]);
}

/** Key without a member id column: normalized name + faction. */
export function naturalKey(name: string, faction: string | null): string {
  return `${norm(name)}|${norm(faction ?? '')}`;
}

// ---------------------------------------------------------------------------
// Guesses for the mapping page. The member always confirms them.
// ---------------------------------------------------------------------------

const HEADER_HINTS: Record<Field, RegExp> = {
  name: /^(name|unit|model|models|kit|item|squad|miniature|mini|box|what)s?\b/,
  faction: /^(army|faction|force|game|system|range|codex|warband|team|allegiance)\b/,
  count: /^(count|qty|quantity|number|no\.?|#|models?|minis?|amount|size|how many)\b/,
  stage: /^(stage|status|progress|state|step|done|where)\b/,
  row_key: /^(id|uid|key|ref)$/,
};

/** Best guess of which column holds each field, from the header row. */
export function guessColumnMap(headers: string[]): ColumnMap {
  const map: ColumnMap = { headers: {} };
  const used = new Set<number>();
  // Stage and count first: "models" could be a name or a count header.
  for (const field of ['row_key', 'stage', 'count', 'faction', 'name'] as const) {
    const idx = headers.findIndex((h, i) => !used.has(i) && HEADER_HINTS[field].test(norm(h)));
    if (idx >= 0) {
      used.add(idx);
      map[field] = indexToColumn(idx);
      map.headers![field] = headers[idx]!;
    }
  }
  return map;
}

/**
 * Words that point at a stage. Specific stage words are checked first, so
 * "base coat done" is base coated, not display ready, and "bases playable"
 * is not "playable". Then the late stages, then "in box" words.
 */
const STAGE_HINTS: Array<[StageId, RegExp]> = [
  [5, /bases? (playable|done|finished|painted)/],
  [4, /bases? textured|textur|basing/],
  [7, /base ?coat|basecoat|blocked|block ?in|wip|in progress|painting|started paint/],
  [6, /prime|undercoat|sprayed|zenithal/],
  [3, /assembl|built|glued|construct/],
  [2, /clean|mould|mold|trimmed|cured|washed/],
  [9, /display|finish|complete|\bdone\b|100%?|showcase|parade/],
  [8, /playable|tabletop|table ready|battle ready|painted|3 colou?r/],
  [1, /box|sprue|shame|pile|unbuilt|new|bought|printed|not started|none|todo|to do|^-?$/],
];

/** Best guess of the stage for a raw sheet value, or null. */
export function guessStage(raw: string): StageId | null {
  const s = norm(raw);
  // Exact stage name, key or number 1-9.
  for (const st of STAGES) {
    if (s === norm(st.name) || s === st.key.replace(/_/g, ' ') || s === st.key || s === String(st.id)) {
      return st.id;
    }
  }
  // "half done", "not finished", "almost painted": not the late stages.
  const partial = /\b(half|part|partly|partially|not|almost|nearly|semi|un)\b/.test(s);
  for (const [id, re] of STAGE_HINTS) {
    if (partial && id >= 8) continue;
    if (re.test(s)) return id;
  }
  return null;
}
