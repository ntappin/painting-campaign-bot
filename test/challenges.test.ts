import { describe, expect, it } from 'vitest';
import { computeChallenge, type ChallengeInput, type ItemHistory } from '../src/scoring/index.js';
import type { StageId } from '../src/stages.js';

const d = (s: string) => new Date(s);
const JAN = { startsAt: d('2027-01-01T00:00:00Z'), endsAt: d('2027-02-01T00:00:00Z') };
const SEASON = d('2027-01-01T00:00:00Z');

function item(
  memberId: string,
  events: [string, StageId, number?][],
  extra: Partial<ItemHistory> = {},
): ItemHistory {
  return {
    itemId: `${memberId}-${Math.random()}`,
    memberId,
    faction: null,
    removedAt: null,
    events: events.map(([at, stage, n]) => ({ seenAt: d(at), toStage: stage, modelCount: n ?? 1 })),
    ...extra,
  };
}

function base(kind: ChallengeInput['kind'], extra: Partial<ChallengeInput> = {}): ChallengeInput {
  return {
    kind,
    ...JAN,
    seasonStart: SEASON,
    asOf: JAN.endsAt,
    memberIds: ['a', 'b', 'c'],
    ...extra,
  };
}

describe('painting competition', () => {
  const entries = [
    { id: 'ea', memberId: 'a', submittedAt: d('2027-01-10') },
    { id: 'eb', memberId: 'b', submittedAt: d('2027-01-20') },
    { id: 'ec', memberId: 'c', submittedAt: d('2027-02-03') }, // late, still counts
  ];

  it('ranks by average vote and counts late entries', () => {
    const votes = [
      { entryId: 'ea', score: 4 },
      { entryId: 'ea', score: 4 },
      { entryId: 'eb', score: 3 },
      { entryId: 'ec', score: 5 },
    ];
    const r = computeChallenge(base('painting_comp', { entries, votes }));
    expect(r.map((x) => [x.memberId, x.rank, x.score])).toEqual([
      ['c', 1, 5],
      ['a', 2, 4],
      ['b', 3, 3],
    ]);
    expect(r[0]!.details).toMatchObject({ entryId: 'ec', votes: 1 });
  });

  it('breaks a tied average by more votes, then the earlier entry', () => {
    const votes = [
      { entryId: 'ea', score: 4 },
      { entryId: 'eb', score: 4 },
      { entryId: 'eb', score: 4 },
      { entryId: 'ec', score: 4 },
      { entryId: 'ec', score: 4 },
    ];
    const r = computeChallenge(base('painting_comp', { entries, votes }));
    expect(r.map((x) => [x.memberId, x.rank])).toEqual([
      ['b', 1],
      ['c', 2],
      ['a', 3],
    ]);
  });

  it('skips entries below the vote minimum and non-members', () => {
    const votes = [
      { entryId: 'ea', score: 5 },
      { entryId: 'eb', score: 3 },
      { entryId: 'eb', score: 3 },
    ];
    const r = computeChallenge(base('painting_comp', { entries, votes, rules: { minVotes: 2 } }));
    expect(r.map((x) => x.memberId)).toEqual(['b']);
    const r2 = computeChallenge(base('painting_comp', { entries, votes, memberIds: ['a'] }));
    expect(r2.map((x) => x.memberId)).toEqual(['a']);
  });
});

describe('speed painting', () => {
  it('mixes time and quality 50/50 by default', () => {
    const entries = [
      { id: 'ea', memberId: 'a', submittedAt: d('2027-06-10') },
      { id: 'eb', memberId: 'b', submittedAt: d('2027-06-10') },
    ];
    const votes = [
      { entryId: 'ea', score: 2 },
      { entryId: 'eb', score: 5 },
    ];
    const timeLogs = [
      { memberId: 'a', startedAt: d('2027-06-01T10:00Z'), endedAt: d('2027-06-01T11:00Z') }, // 60 min
      { memberId: 'b', startedAt: d('2027-06-01T10:00Z'), endedAt: d('2027-06-01T11:00Z') },
      { memberId: 'b', startedAt: d('2027-06-02T10:00Z'), endedAt: d('2027-06-02T11:00Z') }, // 120 total
      { memberId: 'c', startedAt: d('2027-06-02T10:00Z'), endedAt: null }, // never stopped
    ];
    const r = computeChallenge(base('speed_painting', { entries, votes, timeLogs }));
    // a: time 100, quality 40 => 70. b: time 50, quality 100 => 75.
    expect(r.map((x) => [x.memberId, x.score])).toEqual([
      ['b', 75],
      ['a', 70],
    ]);
    const timeHeavy = computeChallenge(base('speed_painting', { entries, votes, timeLogs, rules: { timeWeight: 1 } }));
    expect(timeHeavy[0]!.memberId).toBe('a');
  });
});

describe('model movement challenges', () => {
  const items = [
    // a: 5 models primed during May, 3 already primed before
    item('a', [['2026-12-20', 3, 5], ['2027-05-10', 6, 5]]),
    item('a', [['2026-12-20', 6, 3]]),
    // b: new item added in May already primed earns nothing; another goes 1 -> 9 in May
    item('b', [['2027-05-03', 7, 10]]),
    item('b', [['2026-12-20', 1, 2], ['2027-05-20', 9, 2]]),
    // c: primed after May
    item('c', [['2026-12-20', 1, 4], ['2027-06-02', 6, 4]]),
  ];
  const may = { startsAt: d('2027-05-01'), endsAt: d('2027-06-01'), asOf: d('2027-06-01') };

  it('priming counts models that reached Primed in the month', () => {
    const r = computeChallenge(base('priming', { items, ...may }));
    expect(r.map((x) => [x.memberId, x.score, x.rank])).toEqual([
      ['a', 5, 1],
      ['b', 2, 2],
    ]);
  });

  it('progress check counts from the season start to Playable', () => {
    const r = computeChallenge(base('progress_check', { items, startsAt: d('2027-03-01'), endsAt: d('2027-06-30'), asOf: d('2027-06-30') }));
    expect(r.map((x) => [x.memberId, x.score])).toEqual([['b', 2]]);
  });

  it('basing gives 2 for textured and 3 for playable bases', () => {
    const r = computeChallenge(base('basing', { items, ...may }));
    // a: 5 models cross 4 and 5 => 25. b: 2 models => 10.
    expect(r.map((x) => [x.memberId, x.score])).toEqual([
      ['a', 25],
      ['b', 10],
    ]);
  });

  it('backlog burn is the gain in completion %', () => {
    const r = computeChallenge(base('backlog_burn', { items, ...may }));
    // b: start 0/2 done (the new 10-model item was not there yet); end 2/12 => 16.67
    expect(r.map((x) => [x.memberId, x.score])).toEqual([['b', 16.67]]);
  });

  it('ignores items removed before the end', () => {
    const removed = [item('a', [['2026-12-20', 1, 5], ['2027-05-10', 6, 5]], { removedAt: d('2027-05-20') })];
    expect(computeChallenge(base('priming', { items: removed, ...may }))).toEqual([]);
  });
});

describe('table time', () => {
  it('counts unique models played this season', () => {
    const i1 = item('a', [['2026-12-20', 8, 10]]);
    const i2 = item('a', [['2026-12-20', 8, 5]]);
    const games = [
      { memberId: 'a', itemId: i1.itemId, playedAt: d('2027-02-01') },
      { memberId: 'a', itemId: i1.itemId, playedAt: d('2027-03-01') },
      { memberId: 'a', itemId: i2.itemId, playedAt: d('2026-12-25') }, // last year
      { memberId: 'b', itemId: null, playedAt: d('2027-03-01') },
    ];
    const r = computeChallenge(base('table_time', { items: [i1, i2], games, asOf: d('2027-12-31') }));
    expect(r.map((x) => [x.memberId, x.score])).toEqual([['a', 10]]);
  });
});

describe('fall tournament', () => {
  it('ranks by the share of the army list painted this year', () => {
    const entries = [
      { id: 'ea', memberId: 'a', submittedAt: d('2027-10-10'), listModels: 40, paintedModels: 30 }, // 75%
      { id: 'eb', memberId: 'b', submittedAt: d('2027-10-11'), listModels: 20, paintedModels: 20 }, // 100%
      { id: 'ec', memberId: 'c', submittedAt: d('2027-10-09'), listModels: 80, paintedModels: 60 }, // 75%, bigger list
    ];
    const r = computeChallenge(base('fall_tournament', { entries, asOf: d('2027-10-31') }));
    expect(r.map((x) => [x.memberId, x.rank, x.score])).toEqual([
      ['b', 1, 100],
      ['c', 2, 75],
      ['a', 3, 75],
    ]);
    expect(r[0]!.details).toEqual({ entryId: 'eb', pct: 100, painted: 20, models: 20 });
  });
  it('ignores entries without a list and caps painted at the list size', () => {
    const entries = [
      { id: 'ea', memberId: 'a', submittedAt: d('2027-10-10') },
      { id: 'eb', memberId: 'b', submittedAt: d('2027-10-10'), listModels: 10, paintedModels: 99 },
    ];
    const r = computeChallenge(base('fall_tournament', { entries }));
    expect(r.map((x) => [x.memberId, x.score])).toEqual([['b', 100]]);
  });
});
