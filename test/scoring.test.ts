import { describe, expect, it } from 'vitest';
import { rankLeaderboard, scoreBacklog } from '../src/scoring/index.js';

describe('scoreBacklog', () => {
  it('is all zero for an empty backlog', () => {
    expect(scoreBacklog([])).toEqual({ backlog: 0, completion: 0, stageWork: 0, coverage: 0, total: 0 });
  });

  it('gives 1 point per whole 10 models, capped at 100', () => {
    expect(scoreBacklog([{ modelCount: 29, stage: 1 }]).backlog).toBe(2);
    expect(scoreBacklog([{ modelCount: 1000, stage: 1 }]).backlog).toBe(100);
    expect(scoreBacklog([{ modelCount: 1500, stage: 1 }]).backlog).toBe(100);
  });

  it('scores a fully finished backlog at 300 + backlog points', () => {
    const s = scoreBacklog([{ modelCount: 200, stage: 9 }]);
    expect(s).toEqual({ backlog: 20, completion: 100, stageWork: 100, coverage: 100, total: 320 });
  });

  it('scores an untouched backlog', () => {
    // In box only: 1/27 of stage work, 1/9 coverage (stage 1 reached by all).
    const s = scoreBacklog([{ modelCount: 50, stage: 1 }]);
    expect(s.completion).toBe(0);
    expect(s.stageWork).toBeCloseTo((1 / 27) * 100, 2);
    expect(s.coverage).toBeCloseTo(100 / 9, 2);
    expect(s.total).toBeCloseTo(5 + 3.7 + 11.11, 2);
  });

  it('mixes stages by model count', () => {
    // 10 at display ready, 10 primed (weight 12 of 27).
    const s = scoreBacklog([
      { modelCount: 10, stage: 9 },
      { modelCount: 10, stage: 6 },
    ]);
    expect(s.backlog).toBe(2);
    expect(s.completion).toBe(50);
    expect(s.stageWork).toBeCloseTo(((10 * 27 + 10 * 12) / (20 * 27)) * 100, 2);
    // Stages 1-6 reached by all (100% x6), 7-9 by half (50% x3) => 750/9
    expect(s.coverage).toBeCloseTo(750 / 9, 2);
  });

  it('ignores lines with 0 models', () => {
    expect(scoreBacklog([{ modelCount: 0, stage: 9 }, { modelCount: 10, stage: 1 }]).completion).toBe(0);
  });

  it('never goes over 400', () => {
    expect(scoreBacklog([{ modelCount: 5000, stage: 9 }]).total).toBe(400);
  });
});

describe('rankLeaderboard', () => {
  const p = (total: number, stageWork: number) => ({ backlog: 0, completion: 0, coverage: 0, stageWork, total });
  it('breaks ties by stage work, then by who got there first', () => {
    const ranked = rankLeaderboard([
      { memberId: 'a', parts: p(200, 50), reachedAt: new Date('2027-02-01') },
      { memberId: 'b', parts: p(200, 60), reachedAt: new Date('2027-03-01') },
      { memberId: 'c', parts: p(200, 50), reachedAt: new Date('2027-01-15') },
      { memberId: 'd', parts: p(250, 10), reachedAt: new Date('2027-05-01') },
    ]);
    expect(ranked.map((r) => [r.memberId, r.rank])).toEqual([
      ['d', 1],
      ['b', 2],
      ['c', 3],
      ['a', 4],
    ]);
  });
  it('shares a rank on a full tie', () => {
    const at = new Date('2027-01-01');
    const ranked = rankLeaderboard([
      { memberId: 'a', parts: p(100, 5), reachedAt: at },
      { memberId: 'b', parts: p(100, 5), reachedAt: at },
      { memberId: 'c', parts: p(90, 5), reachedAt: at },
    ]);
    expect(ranked.map((r) => r.rank)).toEqual([1, 1, 3]);
  });
});
