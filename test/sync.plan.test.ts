import { describe, expect, it } from 'vitest';
import {
  columnToIndex, guessColumnMap, guessStage, indexToColumn, naturalKey, parseCount, parseSpreadsheetId,
} from '../src/sync/normalize.js';
import { parseSheet, planSync, type ExistingItem } from '../src/sync/plan.js';
import type { StageId } from '../src/stages.js';

const stages = new Map<string, StageId>([['in box', 1], ['primed', 6], ['done', 9], ['', 1]]);
const map = { name: 'A', faction: 'B', count: 'C', stage: 'D', headers: { name: 'Unit', faction: 'Army', count: 'Qty', stage: 'Status' } };
const header = ['Unit', 'Army', 'Qty', 'Status'];

describe('normalize', () => {
  it('converts column letters both ways', () => {
    expect(indexToColumn(0)).toBe('A');
    expect(indexToColumn(27)).toBe('AB');
    expect(columnToIndex('AB')).toBe(27);
    expect(columnToIndex('1')).toBe(-1);
  });
  it('reads sheet links', () => {
    expect(parseSpreadsheetId('https://docs.google.com/spreadsheets/d/1AbCdEfGhIjKlMnOpQrStUvWxYz_-12345/edit#gid=0'))
      .toBe('1AbCdEfGhIjKlMnOpQrStUvWxYz_-12345');
    expect(parseSpreadsheetId('not a link')).toBeNull();
  });
  it('reads counts', () => {
    expect(parseCount('')).toBe(1);
    expect(parseCount('10')).toBe(10);
    expect(parseCount('10x')).toBe(10);
    expect(parseCount('x5')).toBe(5);
    expect(parseCount('20 models')).toBe(20);
    expect(parseCount('lots')).toBeNull();
  });
  it('guesses columns from headers', () => {
    const g = guessColumnMap(['Unit name', 'Faction', 'Qty', 'Status', 'Notes']);
    expect(g).toMatchObject({ name: 'A', faction: 'B', count: 'C', stage: 'D' });
  });
  it('guesses stages', () => {
    expect(guessStage('Display Ready')).toBe(9);
    expect(guessStage('primed')).toBe(6);
    expect(guessStage('Built')).toBe(3);
    expect(guessStage('pile of shame')).toBe(1);
    expect(guessStage('7')).toBe(7);
    expect(guessStage('banana')).toBeNull();
    expect(guessStage('half done')).toBeNull();
    expect(guessStage('base coat done')).toBe(7);
    expect(guessStage('Bases playable')).toBe(5);
    expect(guessStage('assembled and primed')).toBe(6);
    expect(guessStage('not started')).toBe(1);
  });
});

describe('parseSheet', () => {
  it('reads rows, skips blanks, numbers duplicates, flags unknown values', () => {
    const r = parseSheet([
      ['My backlog'],
      header,
      ['Intercessors', 'Space Marines', '10', 'Primed'],
      ['', '', '', ''],
      ['Intercessors', 'Space Marines', '5', 'in box'],
      ['Ork Boyz', 'Orks', 'lots', 'half done'],
    ], 2, map, stages);
    expect(r.errors).toEqual([]);
    expect(r.rows.map((x) => x.rowKey)).toEqual(['intercessors|space marines', 'intercessors|space marines#2', 'ork boyz|orks']);
    expect(r.rows[2]).toMatchObject({ stage: null, count: null, sheetRow: 6 });
    expect(r.unknowns).toEqual([{ column: 'stage', raw: 'half done' }, { column: 'count', raw: 'lots' }]);
  });
  it('finds a column that moved', () => {
    const r = parseSheet([['Notes', ...header], ['x', 'Tank', 'Orks', '1', 'done']], 1, map, stages);
    expect(r.errors).toEqual([]);
    expect(r.rows[0]).toMatchObject({ name: 'Tank', faction: 'Orks', stage: 9 });
  });
  it('stops if the stage column is gone', () => {
    const r = parseSheet([['Unit', 'Army', 'Qty'], ['Tank', 'Orks', '1']], 1, map, stages);
    expect(r.errors[0]).toMatch(/Status/);
  });
  it('uses an id column when mapped', () => {
    const r = parseSheet([['ID', ...header], ['u1', 'Tank', 'Orks', '1', 'done']], 1,
      { ...map, name: 'B', faction: 'C', count: 'D', stage: 'E', row_key: 'A', headers: { ...map.headers, row_key: 'ID' } }, stages);
    expect(r.rows[0]!.rowKey).toBe('id:u1');
  });
});

function item(p: Partial<ExistingItem> & { id: string; name: string }): ExistingItem {
  return { rowKey: naturalKey(p.name, p.faction ?? 'Orks'), faction: 'Orks', modelCount: 1, stage: 1, rawStage: 'in box', removed: false, ...p };
}
const rowsOf = (...lines: string[][]) => parseSheet([header, ...lines], 1, map, stages).rows;

describe('planSync', () => {
  it('inserts, updates stage, removes', () => {
    const plan = planSync(
      rowsOf(['Tank', 'Orks', '1', 'primed'], ['Boyz', 'Orks', '10', 'in box']),
      [item({ id: 'a', name: 'Tank' }), item({ id: 'b', name: 'Nobz', modelCount: 5 })],
    );
    expect(plan.inserts.map((i) => i.name)).toEqual(['Boyz']);
    expect(plan.changes).toHaveLength(1);
    expect(plan.changes[0]).toMatchObject({ stage: 6, stageChanged: true });
    expect(plan.removals.map((r) => r.id)).toEqual(['b']);
  });
  it('treats a lone rename as the same item', () => {
    const plan = planSync(rowsOf(['Big Tank', 'Orks', '1', 'in box']), [item({ id: 'a', name: 'Tank' })]);
    expect(plan.inserts).toEqual([]);
    expect(plan.removals).toEqual([]);
    expect(plan.changes[0]).toMatchObject({ newRowKey: 'big tank|orks', stageChanged: false });
  });
  it('does not guess a rename when it is unclear', () => {
    const plan = planSync(
      rowsOf(['A2', 'Orks', '1', 'in box'], ['B2', 'Orks', '1', 'in box']),
      [item({ id: 'a', name: 'A' }), item({ id: 'b', name: 'B' })],
    );
    expect(plan.inserts).toHaveLength(2);
    expect(plan.removals).toHaveLength(2);
  });
  it('revives a removed item that comes back', () => {
    const plan = planSync(rowsOf(['Tank', 'Orks', '1', 'in box']), [item({ id: 'a', name: 'Tank', removed: true })]);
    expect(plan.changes[0]).toMatchObject({ revived: true });
  });
  it('keeps the old stage when the new text is unmapped, and skips new unmapped rows', () => {
    const plan = planSync(rowsOf(['Tank', 'Orks', '1', 'half done'], ['Boyz', 'Orks', '1', 'half done']),
      [item({ id: 'a', name: 'Tank', stage: 6, rawStage: 'primed' })]);
    expect(plan.touched.map((t) => t.id)).toEqual(['a']);
    expect(plan.skipped.map((s) => s.name)).toEqual(['Boyz']);
  });
  it('refuses to wipe everything when the sheet reads empty', () => {
    const plan = planSync([], [item({ id: 'a', name: 'Tank' })]);
    expect(plan.errors).toHaveLength(1);
    expect(plan.removals).toEqual([]);
  });
});
