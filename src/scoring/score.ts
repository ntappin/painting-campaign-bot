import { DISPLAY_READY, MAX_WEIGHT_PER_MODEL, STAGES, cumulativeWeight, type StageId } from '../stages.js';

/** One backlog line as scoring sees it: some models, all at one stage. */
export interface ItemState {
  modelCount: number;
  stage: StageId;
}

/** The four leaderboard parts, each 0-100, and their total (0-400). */
export interface ScoreParts {
  backlog: number;
  completion: number;
  stageWork: number;
  coverage: number;
  total: number;
}

export const BACKLOG_PTS_PER_MODELS = 10;
export const PART_MAX = 100;

const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * Score one member's backlog.
 * - backlog:    1 point per 10 models (whole tens), capped at 100.
 * - completion: % of models at Display ready.
 * - stageWork:  weighted stage points earned / most possible (27 per model) * 100.
 * - coverage:   for each of the 9 stages, % of models that reached it; the average.
 */
export function scoreBacklog(items: readonly ItemState[]): ScoreParts {
  const live = items.filter((i) => i.modelCount > 0);
  const models = live.reduce((n, i) => n + i.modelCount, 0);
  if (models === 0) return { backlog: 0, completion: 0, stageWork: 0, coverage: 0, total: 0 };

  const backlog = Math.min(PART_MAX, Math.floor(models / BACKLOG_PTS_PER_MODELS));

  const done = live.filter((i) => i.stage >= DISPLAY_READY).reduce((n, i) => n + i.modelCount, 0);
  const completion = (done / models) * 100;

  const earned = live.reduce((n, i) => n + i.modelCount * cumulativeWeight(i.stage), 0);
  const stageWork = (earned / (models * MAX_WEIGHT_PER_MODEL)) * 100;

  let coverageSum = 0;
  for (const s of STAGES) {
    const reached = live.filter((i) => i.stage >= s.id).reduce((n, i) => n + i.modelCount, 0);
    coverageSum += (reached / models) * 100;
  }
  const coverage = coverageSum / STAGES.length;

  const parts = {
    backlog: round2(backlog),
    completion: round2(completion),
    stageWork: round2(stageWork),
    coverage: round2(coverage),
  };
  return { ...parts, total: round2(parts.backlog + parts.completion + parts.stageWork + parts.coverage) };
}

export interface LeaderboardRow {
  memberId: string;
  parts: ScoreParts;
  /** When the member first reached this total. Earlier wins a tie. */
  reachedAt: Date;
}

/**
 * Sort by total, then stage work, then who reached the total first.
 * Rank is shared only if all three tie.
 */
export function rankLeaderboard<T extends LeaderboardRow>(rows: readonly T[]): (T & { rank: number })[] {
  const sorted = [...rows].sort(
    (a, b) =>
      b.parts.total - a.parts.total ||
      b.parts.stageWork - a.parts.stageWork ||
      a.reachedAt.getTime() - b.reachedAt.getTime(),
  );
  const out: (T & { rank: number })[] = [];
  sorted.forEach((r, i) => {
    const prev = out[i - 1];
    const tied =
      prev &&
      prev.parts.total === r.parts.total &&
      prev.parts.stageWork === r.parts.stageWork &&
      prev.reachedAt.getTime() === r.reachedAt.getTime();
    out.push({ ...r, rank: tied ? prev.rank : i + 1 });
  });
  return out;
}
