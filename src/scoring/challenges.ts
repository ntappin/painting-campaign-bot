import { DISPLAY_READY, type StageId } from '../stages.js';
import { baselineAt, byMember, itemAt, type ItemHistory } from './timeline.js';

export type ChallengeKind =
  | 'painting_comp'
  | 'backlog_burn'
  | 'progress_check'
  | 'basing'
  | 'priming'
  | 'speed_painting'
  | 'build'
  | 'table_time'
  | 'fall_tournament'
  | 'display_push';

/** Optional per-challenge settings, stored in challenges.rules (jsonb). */
export interface ChallengeRules {
  /** painting_comp / speed_painting: votes an entry needs to be ranked. Default 1. */
  minVotes?: number;
  /** speed_painting: share of the score from time (0-1). Default 0.5. */
  timeWeight?: number;
  /** Movement challenges: override the stage a model must reach. */
  stage?: StageId;
  /** painting_comp / speed_painting: take entries after the deadline, during voting. Default false. */
  lateEntries?: boolean;
  /** fall_tournament: fewest models a new faction needs. Default 1. */
  minModels?: number;
}

export interface Entry {
  id: string;
  memberId: string;
  submittedAt: Date;
}
export interface Vote {
  entryId: string;
  score: number;
}
export interface TimeLog {
  memberId: string;
  startedAt: Date;
  endedAt: Date | null;
}
export interface Game {
  memberId: string;
  itemId: string | null;
  playedAt: Date;
}

export interface ChallengeInput {
  kind: ChallengeKind;
  startsAt: Date;
  endsAt: Date;
  seasonStart: Date;
  /** Count up to here: min(now, endsAt) for a live challenge. */
  asOf: Date;
  rules?: ChallengeRules;
  /** Only members in the season. Others are ignored. */
  memberIds: readonly string[];
  items?: readonly ItemHistory[];
  entries?: readonly Entry[];
  votes?: readonly Vote[];
  timeLogs?: readonly TimeLog[];
  games?: readonly Game[];
}

export interface ChallengeScore {
  memberId: string;
  score: number;
  details: Record<string, unknown>;
  /** Used only to break ties on score, compared in order, higher wins. */
  tiebreak?: number[];
}
export interface ChallengeResult extends ChallengeScore {
  rank: number;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Stage a model must reach for each "move models" challenge. */
export const MOVE_TARGET: Partial<Record<ChallengeKind, StageId>> = {
  priming: 6,
  build: 3,
  display_push: DISPLAY_READY,
  progress_check: 8,
};

/** Score every member for a challenge, then rank. Highest score is rank 1. */
export function computeChallenge(input: ChallengeInput): ChallengeResult[] {
  const members = new Set(input.memberIds);
  const scores = scoreChallenge(input).filter((s) => members.has(s.memberId));
  return rankScores(scores);
}

export function scoreChallenge(input: ChallengeInput): ChallengeScore[] {
  switch (input.kind) {
    case 'painting_comp':
      return votedEntries(input);
    case 'speed_painting':
      return speedPainting(input);
    case 'backlog_burn':
      return backlogBurn(input);
    case 'basing':
      return basing(input);
    case 'priming':
    case 'build':
    case 'display_push':
      return movedTo(input, input.rules?.stage ?? MOVE_TARGET[input.kind]!, input.startsAt);
    case 'progress_check':
      // "So far this year": counted from the season start.
      return movedTo(input, input.rules?.stage ?? 8, input.seasonStart);
    case 'table_time':
      return tableTime(input);
    case 'fall_tournament':
      return fallTournament(input);
  }
}

/**
 * Competition ranking (1, 1, 3). Only scores above 0 are ranked.
 * Equal scores are split by `tiebreak`; a full tie shares the rank.
 */
export function rankScores(scores: readonly ChallengeScore[]): ChallengeResult[] {
  const cmp = (a: ChallengeScore, b: ChallengeScore) => {
    if (b.score !== a.score) return b.score - a.score;
    const ta = a.tiebreak ?? [];
    const tb = b.tiebreak ?? [];
    for (let i = 0; i < Math.max(ta.length, tb.length); i++) {
      const d = (tb[i] ?? 0) - (ta[i] ?? 0);
      if (d !== 0) return d;
    }
    return 0;
  };
  const sorted = scores.filter((s) => s.score > 0).sort(cmp);
  const out: ChallengeResult[] = [];
  sorted.forEach(({ tiebreak: _t, ...s }, i) => {
    const prev = out[i - 1];
    const prevScore = sorted[i - 1];
    out.push({ ...s, rank: prev && prevScore && cmp(prevScore, sorted[i]!) === 0 ? prev.rank : i + 1 });
  });
  return out;
}

// ---------------------------------------------------------------------------
// Voted challenges
// ---------------------------------------------------------------------------

interface EntryTally {
  entry: Entry;
  votes: number;
  average: number;
}

function tallyEntries(input: ChallengeInput): EntryTally[] {
  const minVotes = input.rules?.minVotes ?? 1;
  const byEntry = new Map<string, number[]>();
  for (const v of input.votes ?? []) {
    const list = byEntry.get(v.entryId) ?? [];
    list.push(v.score);
    byEntry.set(v.entryId, list);
  }
  // One entry per member: keep the latest if there are several.
  const latest = new Map<string, Entry>();
  for (const e of input.entries ?? []) {
    const cur = latest.get(e.memberId);
    if (!cur || e.submittedAt > cur.submittedAt) latest.set(e.memberId, e);
  }
  const out: EntryTally[] = [];
  for (const entry of latest.values()) {
    const scores = byEntry.get(entry.id) ?? [];
    if (scores.length < minVotes) continue;
    out.push({ entry, votes: scores.length, average: scores.reduce((a, b) => a + b, 0) / scores.length });
  }
  return out;
}

/**
 * January and August painting competitions: highest average community vote
 * (1-5). Late entries count. Ties go to more votes, then the earlier entry.
 */
function votedEntries(input: ChallengeInput): ChallengeScore[] {
  return tallyEntries(input).map((t) => ({
    memberId: t.entry.memberId,
    score: round2(t.average),
    details: { entryId: t.entry.id, average: round2(t.average), votes: t.votes },
    tiebreak: [t.average, t.votes, -t.entry.submittedAt.getTime()],
  }));
}

/**
 * June speed painting: time and quality combined (weights in rules).
 * Time: fastest in the field = 100, others = fastest / theirs * 100.
 * Quality: average vote / 5 * 100.
 */
function speedPainting(input: ChallengeInput): ChallengeScore[] {
  const timeWeight = clamp01(input.rules?.timeWeight ?? 0.5);
  const minutes = new Map<string, number>();
  for (const log of input.timeLogs ?? []) {
    if (!log.endedAt) continue;
    const m = (log.endedAt.getTime() - log.startedAt.getTime()) / 60000;
    if (m > 0) minutes.set(log.memberId, (minutes.get(log.memberId) ?? 0) + m);
  }
  const tallies = tallyEntries(input).filter((t) => minutes.has(t.entry.memberId));
  if (tallies.length === 0) return [];
  const fastest = Math.min(...tallies.map((t) => minutes.get(t.entry.memberId)!));
  return tallies.map((t) => {
    const mins = minutes.get(t.entry.memberId)!;
    const timeScore = (fastest / mins) * 100;
    const qualityScore = (t.average / 5) * 100;
    return {
      memberId: t.entry.memberId,
      score: round2(timeWeight * timeScore + (1 - timeWeight) * qualityScore),
      details: {
        entryId: t.entry.id,
        minutes: Math.round(mins),
        average: round2(t.average),
        votes: t.votes,
        timeScore: round2(timeScore),
        qualityScore: round2(qualityScore),
      },
    };
  });
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

// ---------------------------------------------------------------------------
// Backlog movement challenges
// ---------------------------------------------------------------------------

/** Models that crossed into `target` (or past it) between `from` and asOf. */
function movedTo(input: ChallengeInput, target: StageId, from: Date): ChallengeScore[] {
  const out: ChallengeScore[] = [];
  for (const [memberId, items] of byMember(input.items ?? [])) {
    let models = 0;
    for (const item of items) {
      const start = baselineAt(item, from, input.asOf);
      const end = itemAt(item, input.asOf);
      if (start && end && start.stage < target && end.stage >= target) models += end.modelCount;
    }
    out.push({ memberId, score: models, details: { models, stage: target } });
  }
  return out;
}

/** April: basing points. 2 per model reaching Bases textured, 3 per model reaching Bases playable. */
function basing(input: ChallengeInput): ChallengeScore[] {
  const out: ChallengeScore[] = [];
  for (const [memberId, items] of byMember(input.items ?? [])) {
    let textured = 0;
    let playable = 0;
    for (const item of items) {
      const start = baselineAt(item, input.startsAt, input.asOf);
      const end = itemAt(item, input.asOf);
      if (!start || !end) continue;
      if (start.stage < 4 && end.stage >= 4) textured += end.modelCount;
      if (start.stage < 5 && end.stage >= 5) playable += end.modelCount;
    }
    out.push({ memberId, score: textured * 2 + playable * 3, details: { textured, playable } });
  }
  return out;
}

function completionPct(items: readonly ItemHistory[], at: Date): number {
  let models = 0;
  let done = 0;
  for (const i of items) {
    const s = itemAt(i, at);
    if (!s) continue;
    models += s.modelCount;
    if (s.stage >= DISPLAY_READY) done += s.modelCount;
  }
  return models === 0 ? 0 : (done / models) * 100;
}

/** February: biggest gain in backlog completion % over the month. */
function backlogBurn(input: ChallengeInput): ChallengeScore[] {
  const out: ChallengeScore[] = [];
  for (const [memberId, items] of byMember(input.items ?? [])) {
    const before = completionPct(items, input.startsAt);
    const after = completionPct(items, input.asOf);
    const gain = round2(after - before);
    out.push({ memberId, score: gain, details: { before: round2(before), after: round2(after), gain } });
  }
  return out;
}

/** September: unique models played in games this season (item model counts). */
function tableTime(input: ChallengeInput): ChallengeScore[] {
  const itemsById = new Map((input.items ?? []).map((i) => [i.itemId, i]));
  const played = new Map<string, Set<string>>();
  for (const g of input.games ?? []) {
    if (!g.itemId || g.playedAt < input.seasonStart || g.playedAt > input.asOf) continue;
    const set = played.get(g.memberId) ?? new Set<string>();
    set.add(g.itemId);
    played.set(g.memberId, set);
  }
  const out: ChallengeScore[] = [];
  for (const [memberId, ids] of played) {
    let models = 0;
    for (const id of ids) {
      const item = itemsById.get(id);
      const s = item && (itemAt(item, input.asOf) ?? lastKnown(item));
      models += s ? s.modelCount : 1;
    }
    out.push({ memberId, score: models, details: { models, items: ids.size } });
  }
  return out;
}

function lastKnown(item: ItemHistory) {
  let last: ItemHistory['events'][number] | undefined;
  for (const e of item.events) if (!last || e.seenAt > last.seenAt) last = e;
  return last ? { stage: last.toStage, modelCount: last.modelCount } : null;
}

/**
 * October (draft, rules TBD): a faction counts if none of its models were
 * Playable at the season start and all of them are Playable by asOf.
 * Everyone who qualifies shares rank 1 (score = 1).
 */
function fallTournament(input: ChallengeInput): ChallengeScore[] {
  const minModels = input.rules?.minModels ?? 1;
  const out: ChallengeScore[] = [];
  for (const [memberId, items] of byMember(input.items ?? [])) {
    const factions = new Map<string, ItemHistory[]>();
    for (const i of items) {
      if (!i.faction) continue;
      const key = i.faction.trim().toLowerCase();
      factions.set(key, [...(factions.get(key) ?? []), i]);
    }
    const qualified: string[] = [];
    for (const [, list] of factions) {
      const wasPlayable = list.some((i) => (itemAt(i, input.seasonStart)?.stage ?? 0) >= 8);
      const now = list.map((i) => itemAt(i, input.asOf)).filter((s) => s !== null);
      const models = now.reduce((n, s) => n + s.modelCount, 0);
      if (!wasPlayable && models >= minModels && now.every((s) => s.stage >= 8)) {
        qualified.push(list[0]!.faction!);
      }
    }
    out.push({ memberId, score: qualified.length > 0 ? 1 : 0, details: { factions: qualified } });
  }
  return out;
}
